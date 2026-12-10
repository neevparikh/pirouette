/** Refuse `bash` calls that sit and wait.
 *
 *  Agents waiting on something (a job, CI, a helper) tend to do it inside a
 *  tool call: `sleep 30; tail log`, a `for` loop that polls every 30s,
 *  `gh pr checks --watch`. While that runs the agent shows nothing: no text,
 *  no progress, just a tool call that hasn't returned. Watches
 *  (`pru watch`) exist for exactly this, and the agent can always just end
 *  its turn, but telling agents so in the prompt hasn't been enough.
 *
 *  So this extension reads each `bash` command before it runs and blocks it
 *  when the part that runs in the foreground would wait: `sleep` adding up
 *  to the threshold or more, `sleep` inside a loop, or a command that
 *  follows output forever (`tail -f`, `watch`, `gh pr checks --watch`,
 *  `gh run watch`, `gh event listen`, `kubectl -w`). The block message points at `pru watch`
 *  and at ending the turn.
 *
 *  Not every `sleep` is a wait. Sleeps inside a backgrounded command
 *  (`setsid bash -c '... sleep 30 ...' &`), inside a quoted argument that
 *  another program runs later (`pru watch until`, `docker run img sleep
 *  infinity`), or in a heredoc are not the agent waiting, so the check
 *  parses enough shell to tell those apart: quoting, `&`, `;`/`&&`/`||`/`|`,
 *  subshells and groups, loops, `if`, heredocs and command substitution. It
 *  looks inside `bash -c`, `ssh host '...'` and `python -c` because those
 *  do run in the foreground. A short pause (`kill ...; sleep 2; restart`)
 *  stays allowed.
 *
 *  This is a guard against a habit, not a sandbox: a determined agent can
 *  get past it. When the command can't be parsed the guard lets it run.
 *
 *  Configuration (later wins):
 *    - `[defaults.bash_wait] max_foreground_seconds` in pirouette.toml /
 *      ~/.pirouette/config.toml
 *    - `PIROUETTE_BASH_MAX_WAIT_SECONDS`
 *  `0` turns the guard off.
 */

import type { InlineExtension, ToolCallEvent } from "@earendil-works/pi-coding-agent";

/** Foreground waiting allowed per command, in seconds. Enough for `sleep 2`
 *  while a server binds; not enough to sit on a job. */
export const DEFAULT_MAX_FOREGROUND_WAIT_SECONDS = 5;

/** `[defaults.bash_wait]` as written in TOML. All fields optional. */
export interface BashWaitConfig {
  max_foreground_seconds?: number | string;
}

export interface BashWaitPolicy {
  /** Block a command whose foreground waiting adds up to this many seconds
   *  or more. 0 = guard off. */
  maxForegroundSeconds: number;
}

/** Build the policy from `[defaults.bash_wait]` plus the env override. Bad
 *  values are ignored with a warning, as for the bash timeout. */
export function resolveBashWaitPolicy(
  config: BashWaitConfig | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { policy: BashWaitPolicy; warnings: string[] } {
  const warnings: string[] = [];
  let maxForegroundSeconds = DEFAULT_MAX_FOREGROUND_WAIT_SECONDS;
  const raw = env.PIROUETTE_BASH_MAX_WAIT_SECONDS ?? config?.max_foreground_seconds;
  if (raw !== undefined && raw !== "") {
    const n = typeof raw === "number" ? raw : Number(String(raw).trim());
    if (!Number.isFinite(n) || n < 0) {
      warnings.push(
        `ignoring bash_wait.max_foreground_seconds=${JSON.stringify(raw)}: expected a non-negative number of seconds`,
      );
    } else {
      maxForegroundSeconds = n;
    }
  }
  return { policy: { maxForegroundSeconds }, warnings };
}

export function isBashWaitGuardEnabled(policy: BashWaitPolicy): boolean {
  return policy.maxForegroundSeconds > 0;
}

// ---------------------------------------------------------------------------
// What a command waits for

/** How long the foreground part of a command waits, and on what. */
export interface ForegroundWait {
  /** Seconds; `Infinity` for a loop that sleeps or a follow-forever command. */
  seconds: number;
  /** The waits found, for the block message (e.g. "`sleep 30`"). */
  what: string[];
  /** The command runs `wait`, so backgrounded work becomes a wait too. */
  waitsForJobs?: boolean;
}

const NONE: ForegroundWait = { seconds: 0, what: [] };

function seq(a: ForegroundWait, b: ForegroundWait): ForegroundWait {
  return {
    seconds: a.seconds + b.seconds,
    what: [...a.what, ...b.what],
    waitsForJobs: a.waitsForJobs || b.waitsForJobs,
  };
}

function par(a: ForegroundWait, b: ForegroundWait): ForegroundWait {
  return {
    seconds: Math.max(a.seconds, b.seconds),
    what: [...a.what, ...b.what],
    waitsForJobs: a.waitsForJobs || b.waitsForJobs,
  };
}

function capAt(w: ForegroundWait, seconds: number): ForegroundWait {
  return w.seconds > seconds ? { ...w, seconds } : w;
}

class ShellParseError extends Error {}

/** `sleep`/`timeout` durations: `30`, `1.5`, `2m`, `1h`, `infinity`. */
export function parseDuration(text: string): number | null {
  if (/^inf(inity)?$/i.test(text)) return Infinity;
  const m = /^(\d+(?:\.\d*)?|\.\d+)([smhd]?)$/.exec(text);
  if (!m) return null;
  const mult = { "": 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2] as "" | "s" | "m" | "h" | "d"];
  return Number(m[1]) * mult;
}

// --- Tokenizer -------------------------------------------------------------

type Token =
  | { kind: "word"; text: string; quoted: boolean; subs: string[] }
  | { kind: "op"; op: string };

const OPS = [
  "&&", "||", ";;&", ";;", ";&", "|&", "&>>", "&>", ">>", ">&", "<&", "<>", ">|",
  "<<<", "<<-", "<<", "<(", ">(", "&", ";", "|", "(", ")", "<", ">",
];
const REDIRECTS = new Set(["&>>", "&>", ">>", ">&", "<&", "<>", ">|", "<<<", "<", ">"]);
const WORD_BREAK = new Set([" ", "\t", "\n", ";", "&", "|", "(", ")", "<", ">"]);

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  const heredocs: { delim: string; strip: boolean }[] = [];
  let i = 0;
  const n = src.length;

  /** From just after an opening `(`, find the matching `)`. Returns the
   *  body and the index after the `)`. */
  const readParens = (start: number): [string, number] => {
    let depth = 1;
    let j = start;
    const pending: { delim: string; strip: boolean }[] = [];
    while (j < n) {
      const c = src[j];
      if (c === "\\") {
        j += 2;
        continue;
      }
      if (c === "\n" && pending.length > 0) {
        j = skipHeredocBodies(j + 1, pending.splice(0));
        continue;
      }
      if (c === "<" && src[j + 1] === "<" && src[j + 2] !== "<") {
        const m = /^<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|([^\s;&|()<>]+))/.exec(src.slice(j));
        if (m) {
          pending.push({ delim: m[2] ?? m[3] ?? m[4], strip: m[1] === "-" });
          j += m[0].length;
          continue;
        }
      }
      if (c === "$" && src[j + 1] === "'") {
        j = endOfAnsiC(j + 2);
        continue;
      }
      if (c === "'") {
        const end = src.indexOf("'", j + 1);
        if (end < 0) throw new ShellParseError("unterminated '");
        j = end + 1;
        continue;
      }
      if (c === '"') {
        j++;
        while (j < n && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
        if (j >= n) throw new ShellParseError('unterminated "');
        j++;
        continue;
      }
      if (c === "(") depth++;
      if (c === ")" && --depth === 0) return [src.slice(start, j), j + 1];
      j++;
    }
    throw new ShellParseError("unterminated (");
  };

  /** From the start of a heredoc body, skip each body in turn. Returns
   *  the index after the last delimiter line. */
  const skipHeredocBodies = (start: number, docs: { delim: string; strip: boolean }[]): number => {
    let j = start;
    for (const { delim, strip } of docs) {
      while (j < n) {
        let end = src.indexOf("\n", j);
        if (end < 0) end = n;
        const line = src.slice(j, end);
        j = end + 1;
        if ((strip ? line.replace(/^\t+/, "") : line) === delim) break;
      }
    }
    return Math.min(j, n);
  };

  /** From just after `$'`, the index after the closing `'`. */
  const endOfAnsiC = (start: number): number => {
    let j = start;
    while (j < n && src[j] !== "'") j += src[j] === "\\" ? 2 : 1;
    if (j >= n) throw new ShellParseError("unterminated $'");
    return j + 1;
  };

  const readBackticks = (start: number): [string, number] => {
    let j = start;
    while (j < n && src[j] !== "`") j += src[j] === "\\" ? 2 : 1;
    if (j >= n) throw new ShellParseError("unterminated `");
    return [src.slice(start, j), j + 1];
  };

  /** `$(...)`, `$((...))`, `${...}` or a backtick substitution at `i`, if
   *  there is one. Command substitutions go into `subs`. */
  const readDollar = (subs: string[]): string | null => {
    if (src[i] === "`") {
      const [body, end] = readBackticks(i + 1);
      subs.push(body);
      i = end;
      return "`…`";
    }
    if (src[i] !== "$") return null;
    if (src[i + 1] === "(") {
      const [body, end] = readParens(i + 2);
      i = end;
      if (body.startsWith("(")) return "$((…))"; // arithmetic
      subs.push(body);
      return "$(…)";
    }
    if (src[i + 1] === "{") {
      const end = src.indexOf("}", i + 2);
      if (end < 0) throw new ShellParseError("unterminated ${");
      const raw = src.slice(i, end + 1);
      i = end + 1;
      return raw;
    }
    return null;
  };

  /** A word, or null when the "word" was an fd number before a redirect. */
  const readWord = (): Token | null => {
    let text = "";
    let quoted = false;
    const subs: string[] = [];
    while (i < n) {
      const c = src[i];
      if (WORD_BREAK.has(c)) {
        if ((c === "<" || c === ">") && !quoted && /^\d+$/.test(text)) return null;
        break;
      }
      if (c === "\\") {
        if (src[i + 1] !== "\n") text += src[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (c === "$" && src[i + 1] === "'") {
        const end = endOfAnsiC(i + 2);
        text += src.slice(i + 2, end - 1);
        quoted = true;
        i = end;
        continue;
      }
      if (c === "'") {
        const end = src.indexOf("'", i + 1);
        if (end < 0) throw new ShellParseError("unterminated '");
        text += src.slice(i + 1, end);
        quoted = true;
        i = end + 1;
        continue;
      }
      if (c === '"') {
        quoted = true;
        i++;
        while (i < n && src[i] !== '"') {
          if (src[i] === "\\") {
            text += src[i + 1] ?? "";
            i += 2;
            continue;
          }
          const sub = readDollar(subs);
          if (sub !== null) {
            text += sub;
            continue;
          }
          text += src[i++];
        }
        if (i >= n) throw new ShellParseError('unterminated "');
        i++;
        continue;
      }
      const sub = readDollar(subs);
      if (sub !== null) {
        text += sub;
        continue;
      }
      text += c;
      i++;
    }
    return { kind: "word", text, quoted, subs };
  };

  const skipBlanks = () => {
    while (i < n && (src[i] === " " || src[i] === "\t")) i++;
  };

  while (i < n) {
    const c = src[i];
    if (c === " " || c === "\t") {
      i++;
      continue;
    }
    if (c === "\\" && src[i + 1] === "\n") {
      i += 2;
      continue;
    }
    if (c === "#") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (c === "\n") {
      tokens.push({ kind: "op", op: "\n" });
      i++;
      // Heredoc bodies start on the line after the `<<`; they're data.
      if (heredocs.length > 0) i = skipHeredocBodies(i, heredocs.splice(0));
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op === "<(" || op === ">(") {
      const [body, end] = readParens(i + 2);
      i = end;
      tokens.push({ kind: "word", text: "<(…)", quoted: false, subs: [body] });
      continue;
    }
    if (op === "<<" || op === "<<-") {
      i += op.length;
      skipBlanks();
      const delim = readWord();
      if (!delim || delim.kind !== "word") throw new ShellParseError("bad heredoc");
      heredocs.push({ delim: delim.text, strip: op === "<<-" });
      continue;
    }
    if (op) {
      i += op.length;
      if (REDIRECTS.has(op)) {
        skipBlanks();
        readWord(); // the target
        continue;
      }
      tokens.push({ kind: "op", op });
      continue;
    }
    const word = readWord();
    if (word) tokens.push(word);
  }
  return tokens;
}

// --- Parser ----------------------------------------------------------------

function basename(text: string): string {
  return text.slice(text.lastIndexOf("/") + 1);
}

function code(text: string): string {
  const short = text.length > 60 ? `${text.slice(0, 57)}…` : text;
  return `\`${short}\``;
}

class Parser {
  private p = 0;
  constructor(private readonly tokens: Token[]) {}

  parseAll(): ForegroundWait {
    const result = this.parseList([]);
    if (this.p < this.tokens.length) throw new ShellParseError("unexpected token");
    return result;
  }

  private peek(): Token | undefined {
    return this.tokens[this.p];
  }

  private isOp(op: string, t = this.peek()): boolean {
    return t?.kind === "op" && t.op === op;
  }

  /** An unquoted word, which is what makes a reserved word reserved. */
  private isWord(text: string, t = this.peek()): boolean {
    return t?.kind === "word" && !t.quoted && t.text === text;
  }

  private expectWord(text: string): void {
    if (!this.isWord(text)) throw new ShellParseError(`expected ${text}`);
    this.p++;
  }

  private skipSeparators(): void {
    while (this.isOp("\n") || this.isOp(";")) this.p++;
  }

  private atStop(stops: string[]): boolean {
    const t = this.peek();
    if (!t) return true;
    if (t.kind === "op") return (t.op === ")" && stops.includes(")")) || t.op === ";;";
    return !t.quoted && stops.includes(t.text);
  }

  private parseList(stops: string[]): ForegroundWait {
    let total = NONE;
    let background = NONE;
    this.skipSeparators();
    while (!this.atStop(stops)) {
      const r = this.parseAndOr();
      if (this.isOp("&")) {
        this.p++;
        background = par(background, { ...r, waitsForJobs: false });
      } else {
        if (r.waitsForJobs) total = seq(total, background);
        total = seq(total, { ...r, waitsForJobs: false });
      }
      this.skipSeparators();
    }
    return total;
  }

  private parseAndOr(): ForegroundWait {
    let r = this.parsePipeline();
    while (this.isOp("&&") || this.isOp("||")) {
      this.p++;
      while (this.isOp("\n")) this.p++;
      r = seq(r, this.parsePipeline());
    }
    return r;
  }

  private parsePipeline(): ForegroundWait {
    for (;;) {
      if (this.isWord("!") || this.isWord("time")) this.p++;
      else if (this.isWord("-p") && this.isWord("time", this.tokens[this.p - 1])) this.p++;
      else break;
    }
    let r = this.parseCommand();
    while (this.isOp("|") || this.isOp("|&")) {
      this.p++;
      while (this.isOp("\n")) this.p++;
      r = par(r, this.parseCommand());
    }
    return r;
  }

  private parseCommand(): ForegroundWait {
    const t = this.peek();
    if (this.isOp("(")) {
      this.p++;
      const r = this.parseList([")"]);
      if (!this.isOp(")")) throw new ShellParseError("expected )");
      this.p++;
      return r;
    }
    if (this.isWord("{")) {
      this.p++;
      const r = this.parseList(["}"]);
      this.expectWord("}");
      return r;
    }
    if (this.isWord("while") || this.isWord("until")) {
      const kw = (t as { text: string }).text;
      this.p++;
      const cond = this.parseList(["do"]);
      this.expectWord("do");
      const body = this.parseList(["done"]);
      this.expectWord("done");
      const both = seq(cond, body);
      if (both.seconds <= 0) return { ...both, seconds: 0 };
      return { seconds: Infinity, what: [`a \`${kw}\` loop that waits (${both.what.join(", ")})`] };
    }
    if (this.isWord("for")) return this.parseFor();
    if (this.isWord("if")) return this.parseIf();
    if (this.isWord("case")) {
      // Patterns like `a)` defeat the list grammar; skip it whole.
      let depth = 0;
      while (this.peek()) {
        if (this.isWord("case")) depth++;
        if (this.isWord("esac") && --depth === 0) {
          this.p++;
          return NONE;
        }
        this.p++;
      }
      throw new ShellParseError("unterminated case");
    }
    if (this.isWord("function") || (t?.kind === "word" && this.isOp("(", this.tokens[this.p + 1]))) {
      // A function definition runs nothing.
      this.p += this.isWord("function") ? 2 : 1;
      if (this.isOp("(")) this.p += 2;
      while (this.isOp("\n")) this.p++;
      this.parseCommand();
      return NONE;
    }
    const words: Extract<Token, { kind: "word" }>[] = [];
    while (this.peek()?.kind === "word") words.push(this.tokens[this.p++] as (typeof words)[number]);
    if (words.length === 0) throw new ShellParseError("expected a command");
    return analyzeSimple(words);
  }

  private parseFor(): ForegroundWait {
    this.p++; // for
    let iterations: number | null = null;
    if (this.isOp("(")) {
      // for ((...)); do — count unknown.
      while (this.peek() && !this.isWord("do")) this.p++;
    } else {
      this.p++; // name
      while (this.isOp("\n")) this.p++;
      if (this.isWord("in")) {
        this.p++;
        let count = 0;
        let literal = true;
        while (this.peek()?.kind === "word") {
          const w = this.tokens[this.p++] as Extract<Token, { kind: "word" }>;
          count++;
          if (w.subs.length > 0 || /[$*?[{]/.test(w.text)) literal = false;
        }
        iterations = literal ? count : null;
      }
      this.skipSeparators();
    }
    this.expectWord("do");
    const body = this.parseList(["done"]);
    this.expectWord("done");
    if (body.seconds <= 0) return { ...body, seconds: 0 };
    if (iterations !== null) return { ...body, seconds: body.seconds * iterations };
    return { seconds: Infinity, what: [`a \`for\` loop that waits (${body.what.join(", ")})`] };
  }

  private parseIf(): ForegroundWait {
    this.p++; // if
    let r = this.parseList(["then"]);
    this.expectWord("then");
    r = seq(r, this.parseList(["elif", "else", "fi"]));
    while (this.isWord("elif")) {
      this.p++;
      r = seq(r, this.parseList(["then"]));
      this.expectWord("then");
      r = seq(r, this.parseList(["elif", "else", "fi"]));
    }
    if (this.isWord("else")) {
      this.p++;
      r = seq(r, this.parseList(["fi"]));
    }
    this.expectWord("fi");
    return r;
  }
}

function analyzeSource(src: string): ForegroundWait {
  return new Parser(tokenize(src)).parseAll();
}

type Word = { text: string; quoted: boolean; subs: string[] };

function analyzeSimple(words: Word[]): ForegroundWait {
  let r = NONE;
  for (const w of words) for (const sub of w.subs) r = seq(r, analyzeSource(sub));

  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i].text) && !words[i].quoted) i++;

  let cap = Infinity;
  const skipOptions = (withArg: string[] = []) => {
    while (i < words.length && words[i].text.startsWith("-") && words[i].text !== "-") {
      const opt = words[i].text;
      i++;
      if (opt === "--") break;
      if (withArg.includes(opt)) i++;
    }
  };
  for (;;) {
    if (i >= words.length) return r;
    const name = basename(words[i].text);
    if (name === "timeout") {
      i++;
      skipOptions(["-s", "-k", "--signal", "--kill-after"]);
      const d = words[i] ? parseDuration(words[i].text) : null;
      cap = Math.min(cap, d ?? Infinity);
      i++;
    } else if (name === "setsid") {
      i++;
      const opts: string[] = [];
      while (i < words.length && words[i].text.startsWith("-")) opts.push(words[i++].text);
      // `setsid -f` forks and returns at once.
      if (opts.some((o) => o === "--fork" || /^-[a-z]*f/.test(o))) return r;
    } else if (["nohup", "command", "exec", "time", "builtin", "stdbuf", "nice", "ionice"].includes(name)) {
      i++;
      skipOptions(["-n", "-c", "-p"]);
    } else if (name === "env") {
      i++;
      while (i < words.length && (words[i].text.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i].text))) {
        const opt = words[i++].text;
        if (opt === "-u" || opt === "-C" || opt === "-S") i++;
      }
    } else if (name === "sudo") {
      i++;
      skipOptions(["-u", "-g", "-C", "-h", "-p", "-U", "-r", "-t", "-D"]);
    } else {
      break;
    }
  }
  const cmd = basename(words[i].text);
  const args = words.slice(i + 1);
  return seq(r, capAt(analyzeCommand(cmd, args), cap));
}

function analyzeCommand(cmd: string, args: Word[]): ForegroundWait {
  const texts = args.map((a) => a.text);
  const forever = (what: string): ForegroundWait => ({ seconds: Infinity, what: [what] });
  // `gh run watch --help` and friends print usage and exit.
  const asksForHelp = texts.includes("--help") || texts.includes("-h");

  switch (cmd) {
    case "sleep": {
      const durations = texts.filter((t) => t !== "--");
      let seconds = 0;
      for (const t of durations) seconds += parseDuration(t) ?? Infinity;
      if (durations.length === 0) return NONE;
      return { seconds, what: [code(["sleep", ...texts].join(" "))] };
    }
    case "bash":
    case "sh":
    case "dash":
    case "zsh":
    case "ksh": {
      for (let k = 0; k < texts.length; k++) {
        const t = texts[k];
        if (t === "-o" || t === "+o") {
          k++;
          continue;
        }
        if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(t)) return texts[k + 1] ? analyzeSource(texts[k + 1]) : NONE;
        if (!t.startsWith("-") && !t.startsWith("+")) return NONE; // a script file
      }
      return NONE;
    }
    case "ssh": {
      const withArg = "bBcDEeFIiJLlmOoPpQRSWw";
      let k = 0;
      while (k < texts.length && texts[k].startsWith("-") && texts[k].length > 1) {
        const flags = texts[k].slice(1);
        k++;
        for (let f = 0; f < flags.length; f++) {
          if (withArg.includes(flags[f])) {
            if (f === flags.length - 1) k++;
            break;
          }
        }
      }
      const remote = texts.slice(k + 1).join(" ");
      return remote.trim() ? analyzeSource(remote) : NONE;
    }
    case "tail":
      return !asksForHelp && texts.some((t) => /^-[A-Za-z0-9]*[fF]/.test(t) || t.startsWith("--follow"))
        ? forever(code(["tail", ...texts].join(" ")))
        : NONE;
    case "watch":
      if (asksForHelp) return NONE;
      return forever(code(["watch", ...texts].join(" ")));
    case "gh":
      if (asksForHelp) return NONE;
      if (texts.includes("--watch") || (texts[0] === "run" && texts[1] === "watch")) {
        return forever(code(["gh", ...texts].join(" ")));
      }
      if (texts[0] === "event" && texts[1] === "listen") {
        // Waits for the next event, up to `--timeout` if given.
        const k = texts.findIndex((t) => t === "--timeout" || t.startsWith("--timeout="));
        const value = k < 0 ? undefined : texts[k].includes("=") ? texts[k].split("=")[1] : texts[k + 1];
        const seconds = value ? (parseDuration(value) ?? Infinity) : Infinity;
        return { seconds, what: [code(["gh", ...texts].join(" "))] };
      }
      return NONE;
    case "kubectl":
      if (asksForHelp) return NONE;
      if (texts.some((t) => t === "-w" || t.startsWith("--watch"))) {
        return forever(code(["kubectl", ...texts].join(" ")));
      }
      return NONE;
    case "read": {
      const k = texts.findIndex((t) => t.startsWith("-t"));
      if (k < 0) return NONE;
      const value = texts[k] === "-t" ? texts[k + 1] : texts[k].slice(2);
      const seconds = value ? (parseDuration(value) ?? Infinity) : Infinity;
      return { seconds, what: [code(["read", ...texts].join(" "))] };
    }
    case "wait":
      return { seconds: 0, what: [], waitsForJobs: true };
    default:
      if (/^python[\d.]*$/.test(cmd)) {
        const k = texts.indexOf("-c");
        return k >= 0 && texts[k + 1] ? analyzePython(texts[k + 1]) : NONE;
      }
      return NONE;
  }
}

function analyzePython(src: string): ForegroundWait {
  const calls = [...src.matchAll(/\bsleep\(\s*([^)]*?)\s*\)/g)];
  if (calls.length === 0) return NONE;
  const what = [code(`time.sleep(${calls[0][1]})`)];
  if (/\b(while|for)\b/.test(src)) return { seconds: Infinity, what };
  let seconds = 0;
  for (const m of calls) seconds += parseDuration(m[1]) ?? Infinity;
  return { seconds, what };
}

/** How long `command` would wait in the foreground, or null when it can't
 *  be parsed (the guard then lets it run). */
export function findForegroundWait(command: string): ForegroundWait | null {
  try {
    return analyzeSource(command);
  } catch (err) {
    if (err instanceof ShellParseError) return null;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// The guard

/** What the agent reads instead of its command's output. */
export function bashWaitBlockReason(policy: BashWaitPolicy, wait: ForegroundWait): string {
  const how = Number.isFinite(wait.seconds)
    ? `would wait about ${Math.round(wait.seconds)}s in the foreground`
    : "would wait in the foreground with no end";
  const what = [...new Set(wait.what)].slice(0, 3).join(", ");
  return [
    `[pirouette] Not run: this command ${how} (${what}). While a tool call waits, nobody can see what` +
      " you are doing, so pirouette doesn't run commands that sit and wait. Instead:",
    "  - If there is other work to do, do it, and look again when you next have a reason to.",
    "  - If you are waiting for something, set a watch and end your turn with a one-line status." +
      " The watch's message starts your next turn:",
    "      pru watch cmd '<command>'                  # run it in the background, wake on exit",
    "      pru watch until '<check>'                  # wake when a cheap check first succeeds",
    "      pru watch pr <number>                      # CI, reviews, merge",
    "      pru watch timer 10m --note '<what to do next>'",
    "  - A helper you briefed with `pru send` messages you when it reports; don't sleep to check on it.",
    `Short pauses (under ${policy.maxForegroundSeconds}s in total, not in a loop) are fine, e.g. \`sleep 2\`` +
      " while a server starts. Sleeps inside a backgrounded command (`setsid ... &`) or a `pru watch` don't count.",
  ].join("\n");
}

/** Decide whether to block one `bash` command. Pure, for tests. */
export function decideBashWait(
  policy: BashWaitPolicy,
  command: string | undefined,
): { block: true; reason: string; wait: ForegroundWait } | null {
  if (!isBashWaitGuardEnabled(policy) || !command) return null;
  const wait = findForegroundWait(command);
  if (!wait || wait.seconds < policy.maxForegroundSeconds) return null;
  return { block: true, reason: bashWaitBlockReason(policy, wait), wait };
}

/** System prompt section, so the first wait is avoided rather than blocked. */
export function bashWaitGuidance(policy: BashWaitPolicy): string | null {
  if (!isBashWaitGuardEnabled(policy)) return null;
  return [
    "## Waiting",
    "",
    "Don't wait inside a tool call: nobody can see what you're doing while it waits. A `bash`" +
      ` command that sleeps for ${policy.maxForegroundSeconds}s or more in total, sleeps inside a loop,` +
      " or follows output (`tail -f`, `watch`, `gh pr checks --watch`, `gh run watch`) is refused" +
      " before it runs.",
    "",
    "When you would otherwise wait, do other work, or set a watch and end your turn with a one-line" +
      " status: `pru watch cmd '<command>'` runs a command in the background and wakes you when it" +
      " exits; `pru watch until '<check>'`, `pru watch pr <n>` and `pru watch timer <duration>`" +
      " cover the rest. Inside `pru watch cmd` a command may block, and the watch fires the moment it" +
      " exits, so prefer it to a polling `until` when something can wait for the event itself" +
      " (`gh run watch <id>`, `tail --pid=<pid> -f /dev/null`, a `while pgrep` loop over ssh)." +
      " A helper you briefed with `pru send` messages you when it reports.",
  ].join("\n");
}

/** The inline pi extension: block waiting `bash` calls before they run. */
export function createBashWaitGuardExtension(
  policy: BashWaitPolicy,
  log: (message: string) => void = () => {},
): InlineExtension {
  return {
    name: "bash-wait-guard",
    factory: (pi) => {
      pi.on("tool_call", (event: ToolCallEvent) => {
        if (event.toolName !== "bash") return;
        const command = (event.input as { command?: string }).command;
        const decision = decideBashWait(policy, command);
        if (!decision) return;
        log(`[bash-wait-guard] blocked (${decision.wait.what.join(", ")}): ${(command ?? "").slice(0, 120)}`);
        return { block: true, reason: decision.reason };
      });
    },
  };
}
