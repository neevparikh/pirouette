// Recognise bash tool calls whose only job is to message another agent
// (`pru send <agent> "..."`), so the transcript can draw them as a message
// rather than as a shell command. Pure ES module, no DOM.
//
// The parser is deliberately strict. A command qualifies only if every part
// of it is one of:
//   - `pru send ...`, optionally piped into `tail` / `head` / `cat`,
//     with output redirections;
//   - `cat > FILE <<'EOF' ... EOF` writing a brief that a later
//     `pru send --message-file FILE` (or `"$(cat FILE)"`) reads;
//   - setup with no visible effect: `cd`, `export X=...`, `X=...`, `true`.
// Anything else (a loop, a `sleep; pru list`, a git push) means the call
// does more than send a message, and it is drawn as an ordinary bash call.

/**
 * @typedef {Object} AgentSend
 * @property {string} target       Agent id or name as written.
 * @property {string | null} text  The message body, or null when it comes
 *           from a file this command didn't write (see `messageFile`).
 * @property {string} [messageFile] `--message-file` path, when `text` is null.
 * @property {boolean} followUp    `--follow-up`.
 * @property {boolean} asUser      `--as-user`.
 * @property {string[]} attach     `--attach` paths.
 */

/** `subst`: the word holds a command substitution the shell would run.
 *  @typedef {{ type: "word", value: string, raw: string, subst: boolean }} WordTok */
/** @typedef {{ type: "op", value: string }} OpTok */
/** @typedef {{ type: "redir", op: string, fd: string, target: string, heredoc?: string }} RedirTok */

class Unsupported extends Error {}

const OPS = ["&&", "||", ";;", "|&", ";", "|", "&", "(", ")", "\n"];

/** Find the end (exclusive) of a `$(...)` starting at `i` (pointing just
 *  past `$(`), honouring quotes and nesting. */
function skipSubst(s, i) {
  let depth = 1;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\") { i += 2; continue; }
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) throw new Unsupported("unterminated quote");
      i = j + 1;
      continue;
    }
    if (c === '"') { i = skipDouble(s, i + 1); continue; }
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i + 1;
    i++;
  }
  throw new Unsupported("unterminated $(");
}

/** End (exclusive) of a double-quoted string whose body starts at `i`. */
function skipDouble(s, i) {
  while (i < s.length) {
    const c = s[i];
    if (c === "\\") { i += 2; continue; }
    if (c === '"') return i + 1;
    if (c === "$" && s[i + 1] === "(") { i = skipSubst(s, i + 2); continue; }
    i++;
  }
  throw new Unsupported("unterminated double quote");
}

const ANSI_C = { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"', a: "\x07", b: "\b", e: "\x1b", E: "\x1b" };

/** Split a shell command into words, operators and redirections. Values
 *  are the words after quote removal; expansions (`$X`, `$(...)`) are kept
 *  as written, since there is no shell to expand them. */
export function tokenize(s) {
  /** @type {(WordTok|OpTok|RedirTok)[]} */
  const toks = [];
  /** Heredocs whose bodies start after the next newline. */
  const pendingHeredocs = [];
  let i = 0;
  let word = null;
  let raw = "";
  let subst = false;
  let pendingRedir = null;

  const flush = () => {
    if (word === null) return;
    if (pendingRedir) {
      pendingRedir.target = word;
      if (pendingRedir.op === "<<" || pendingRedir.op === "<<-") {
        pendingHeredocs.push({
          tok: pendingRedir,
          delim: word,
          strip: pendingRedir.op === "<<-",
          expands: !/['"\\]/.test(raw),
        });
      }
      toks.push(pendingRedir);
      pendingRedir = null;
    } else {
      toks.push({ type: "word", value: word, raw, subst });
    }
    word = null;
    raw = "";
    subst = false;
  };
  const append = (value, rawPart) => {
    word = (word ?? "") + value;
    raw += rawPart;
  };

  while (i < s.length) {
    const c = s[i];
    if (c === " " || c === "\t") { flush(); i++; continue; }
    if (c === "\\") {
      if (s[i + 1] === "\n") { i += 2; continue; }
      append(s[i + 1] ?? "", s.slice(i, i + 2));
      i += 2;
      continue;
    }
    if (c === "#" && word === null) {
      while (i < s.length && s[i] !== "\n") i++;
      continue;
    }
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) throw new Unsupported("unterminated quote");
      append(s.slice(i + 1, j), s.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    if (c === "$" && s[i + 1] === "'") {
      let j = i + 2;
      let v = "";
      while (j < s.length && s[j] !== "'") {
        if (s[j] === "\\" && j + 1 < s.length) {
          v += ANSI_C[s[j + 1]] ?? "\\" + s[j + 1];
          j += 2;
        } else v += s[j++];
      }
      if (j >= s.length) throw new Unsupported("unterminated $'");
      append(v, s.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    if (c === '"') {
      const end = skipDouble(s, i + 1);
      let v = "";
      if (/(^|[^\\])(\$\(|`)/.test(s.slice(i + 1, end - 1))) subst = true;
      for (let j = i + 1; j < end - 1; j++) {
        if (s[j] === "\\" && "$`\"\\\n".includes(s[j + 1])) {
          if (s[j + 1] !== "\n") v += s[j + 1];
          j++;
        } else v += s[j];
      }
      append(v, s.slice(i, end));
      i = end;
      continue;
    }
    if (c === "$" && s[i + 1] === "(") {
      const end = skipSubst(s, i + 2);
      subst = true;
      append(s.slice(i, end), s.slice(i, end));
      i = end;
      continue;
    }
    if (c === "`") {
      const j = s.indexOf("`", i + 1);
      if (j < 0) throw new Unsupported("unterminated backtick");
      subst = true;
      append(s.slice(i, j + 1), s.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    // Redirections, with an optional fd number written just before them.
    const redir = /^(&>>?|<<<|<<-|<<|>>|>&|<&|>\||>|<)/.exec(s.slice(i));
    if (redir) {
      let fd = "";
      if (word !== null && /^\d+$/.test(raw)) {
        fd = word;
        word = null;
        raw = "";
      } else flush();
      if (pendingRedir) throw new Unsupported("redirection without target");
      i += redir[1].length;
      // `2>&1`, `>&2`: the target is an fd, written without a space.
      if ((redir[1] === ">&" || redir[1] === "<&") && /[\d-]/.test(s[i] ?? "")) {
        const m = /^(\d+|-)/.exec(s.slice(i));
        toks.push({ type: "redir", op: redir[1], fd, target: m[1] });
        i += m[1].length;
        continue;
      }
      pendingRedir = { type: "redir", op: redir[1], fd, target: "" };
      continue;
    }
    const op = OPS.find((o) => s.startsWith(o, i));
    if (op) {
      flush();
      if (pendingRedir) throw new Unsupported("redirection without target");
      toks.push({ type: "op", value: op });
      i += op.length;
      if (op === "\n" && pendingHeredocs.length > 0) {
        for (const h of pendingHeredocs.splice(0)) {
          const lines = [];
          for (;;) {
            if (i >= s.length) throw new Unsupported("unterminated heredoc");
            let nl = s.indexOf("\n", i);
            if (nl < 0) nl = s.length;
            let line = s.slice(i, nl);
            i = nl + 1;
            if (h.strip) line = line.replace(/^\t+/, "");
            if (line === h.delim) break;
            lines.push(line);
          }
          h.tok.heredoc = lines.length > 0 ? lines.join("\n") + "\n" : "";
          // An unquoted delimiter lets the shell run `$(...)` in the body.
          if (h.expands && /(^|[^\\])(\$\(|`)/.test(h.tok.heredoc)) {
            throw new Unsupported("command substitution in heredoc");
          }
        }
      }
      continue;
    }
    append(c, c);
    i++;
  }
  flush();
  if (pendingRedir) throw new Unsupported("redirection without target");
  if (pendingHeredocs.length > 0) throw new Unsupported("unterminated heredoc");
  return toks;
}

/** Group tokens into pipelines of simple commands. */
function pipelines(toks) {
  const out = [];
  let pipeline = [];
  let cmd = { words: [], redirs: [] };
  const endCmd = () => {
    if (cmd.words.length === 0 && cmd.redirs.length === 0) return false;
    pipeline.push(cmd);
    cmd = { words: [], redirs: [] };
    return true;
  };
  for (const t of toks) {
    if (t.type === "word") cmd.words.push(t);
    else if (t.type === "redir") cmd.redirs.push(t);
    else if (t.value === "|") {
      if (!endCmd()) throw new Unsupported("empty pipe stage");
    } else if (["&&", "||", ";", "\n"].includes(t.value)) {
      endCmd();
      if (pipeline.length > 0) out.push(pipeline);
      pipeline = [];
    } else {
      // `&`, `|&`, subshells, `;;`: more than we want to vouch for.
      throw new Unsupported(`operator ${JSON.stringify(t.value)}`);
    }
  }
  endCmd();
  if (pipeline.length > 0) out.push(pipeline);
  return out;
}

const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PRU_RE = /(^|\/)(pru|pirouette)$/;

/** True if a redirection only discards or merges output. */
function harmlessRedir(r) {
  if (r.op === ">&" || r.op === "<&") return true;
  if ((r.op === ">" || r.op === ">>" || r.op === "&>" || r.op === "&>>") && r.target === "/dev/null") return true;
  return false;
}

/** Parse `pru send` arguments (after `send`). */
function parseSendArgs(words, files) {
  let target = null;
  let message = null;
  let messageFile = null;
  let followUp = false;
  let asUser = false;
  const attach = [];
  let opts = true;
  for (let k = 0; k < words.length; k++) {
    const w = words[k];
    const v = w.value;
    if (opts && v === "--") { opts = false; continue; }
    if (opts && v.startsWith("-") && v !== "-") {
      const [flag, inline] = v.startsWith("--") && v.includes("=") ? [v.slice(0, v.indexOf("=")), v.slice(v.indexOf("=") + 1)] : [v, null];
      const takeValue = () => {
        if (inline !== null) return inline;
        const next = words[++k];
        if (!next) throw new Unsupported(`${flag} without a value`);
        return next.value;
      };
      if (flag === "-f" || flag === "--message-file") messageFile = takeValue();
      else if (flag === "--attach") attach.push(takeValue());
      else if (flag === "--follow-up") followUp = true;
      else if (flag === "--as-user") asUser = true;
      else throw new Unsupported(`unknown flag ${flag}`);
      continue;
    }
    if (target === null) target = v;
    else if (message === null) message = w;
    else throw new Unsupported("extra argument");
  }
  if (!target) throw new Unsupported("no target");
  let text;
  if (messageFile !== null) {
    if (message !== null) throw new Unsupported("message and --message-file");
    if (files.has(messageFile)) {
      text = files.get(messageFile);
      files.used.add(messageFile);
    } else {
      // Written by an earlier tool call; the transcript looks it up.
      return { target, text: null, messageFile, followUp, asUser, attach };
    }
  } else if (message !== null) {
    // `"$(cat FILE)"` reading a brief written earlier in the command.
    const m = /^\$\(\s*cat\s+(?:<\s*)?([^\s()$`;|&<>]+)\s*\)$/.exec(message.value);
    if (m && files.has(m[1])) {
      text = files.get(m[1]).replace(/\n+$/, "");
      files.used.add(m[1]);
    } else if (m) {
      return { target, text: null, messageFile: m[1], followUp, asUser, attach };
    } else if (message.subst) {
      // The shell would splice command output in; what we'd show isn't
      // what was sent.
      throw new Unsupported("command substitution in message");
    } else {
      text = message.value;
    }
  } else if (attach.length > 0) {
    text = "";
  } else {
    throw new Unsupported("no message");
  }
  return { target, text, followUp, asUser, attach };
}

/** The send a pipeline makes if it is `pru send ...` (optionally piped
 *  through an output filter), null if it isn't one; throws Unsupported if
 *  it is one but does something else too. */
function sendFromPipeline(words, pipeline, files) {
  const [first, ...rest] = pipeline;
  if (!PRU_RE.test(words[0]?.value ?? "") || words[1]?.value !== "send") return null;
  if (!first.redirs.every(harmlessRedir)) throw new Unsupported("redirection");
  checkOutputFilters(rest);
  return parseSendArgs(words.slice(2), files);
}

function checkOutputFilters(stages) {
  for (const stage of stages) {
    if (!OUTPUT_FILTERS.has(stage.words[0]?.value ?? "")) throw new Unsupported("pipe");
    if (stage.words.slice(1).some((w) => !w.value.startsWith("-"))) throw new Unsupported("pipe");
    if (!stage.redirs.every(harmlessRedir)) throw new Unsupported("pipe");
  }
}

/** Parse `for VAR in W...; do <sends>; done` starting at pipeline `p`.
 *  Returns the sends, one per value per body send, and the index of the
 *  pipeline holding `done`. */
function parseForLoop(list, p, files) {
  const head = list[p][0];
  const [, varTok, inTok, ...values] = head.words;
  if (!varTok || !/^[A-Za-z_]\w*$/.test(varTok.value) || inTok?.value !== "in" || head.redirs.length > 0) {
    throw new Unsupported("for loop");
  }
  const ref = new RegExp(`^\\$(?:${varTok.value}|\\{${varTok.value}\\})$`);
  const body = [];
  let q = p + 1;
  for (; ; q++) {
    const pipeline = list[q];
    if (!pipeline) throw new Unsupported("unterminated for loop");
    const [first, ...rest] = pipeline;
    let words = first.words;
    if (q === p + 1) {
      if (words[0]?.value !== "do") throw new Unsupported("for loop");
      words = words.slice(1);
      if (words.length === 0 && rest.length === 0 && first.redirs.length === 0) continue;
    }
    if (words[0]?.value === "done") {
      if (words.length !== 1 || !first.redirs.every(harmlessRedir)) throw new Unsupported("done");
      checkOutputFilters(rest);
      break;
    }
    const send = sendFromPipeline(words, [{ ...first, words }, ...rest], files);
    if (!send) throw new Unsupported("loop body");
    body.push(send);
  }
  if (body.length === 0) throw new Unsupported("empty loop");
  const sends = [];
  for (const v of values) {
    for (const send of body) {
      sends.push(ref.test(send.target) ? { ...send, target: v.value } : send);
    }
  }
  return { sends, end: q };
}

/** Commands that only tidy the output of `pru send`. */
const OUTPUT_FILTERS = new Set(["tail", "head", "cat"]);

/**
 * The messages a bash command sends, or null if it does anything besides
 * sending them (see the top of this file).
 * @param {string} command
 * @returns {AgentSend[] | null}
 */
export function parseAgentSends(command) {
  if (typeof command !== "string" || !/\b(pru|pirouette)\s/.test(command)) return null;
  try {
    const sends = [];
    const files = Object.assign(new Map(), { used: new Set() });
    const list = pipelines(tokenize(command));
    for (let p = 0; p < list.length; p++) {
      const pipeline = list[p];
      const [first, ...rest] = pipeline;
      let words = first.words;
      while (words.length > 0 && ASSIGN_RE.test(words[0].value)) words = words.slice(1);
      const name = words[0]?.value ?? "";
      const send = sendFromPipeline(words, pipeline, files);
      if (send) {
        sends.push(send);
        continue;
      }
      if (name === "for" && words === first.words && rest.length === 0) {
        // `for a in X Y; do pru send $a ...; done`: the same message to
        // several agents.
        const loop = parseForLoop(list, p, files);
        sends.push(...loop.sends);
        p = loop.end;
        continue;
      }
      if (rest.length > 0) return null;
      if (words.length === 0) {
        // Bare assignments, e.g. `ID=abc123;`.
        if (first.redirs.length > 0) return null;
        continue;
      }
      if (name === "cd" || name === "true") {
        if (first.redirs.length > 0 && !first.redirs.every(harmlessRedir)) return null;
        continue;
      }
      if (name === "export") {
        if (!words.slice(1).every((w) => ASSIGN_RE.test(w.value))) return null;
        continue;
      }
      if (name === "cat" && words.length === 1) {
        // `cat > FILE <<'EOF' ... EOF`, writing a brief.
        const heredoc = first.redirs.find((r) => r.heredoc !== undefined);
        const outs = first.redirs.filter((r) => r.op === ">" && r.fd === "");
        if (!heredoc || outs.length !== 1 || first.redirs.length !== 2) return null;
        files.set(outs[0].target, heredoc.heredoc);
        continue;
      }
      return null;
    }
    // Every brief written here must be one that gets sent.
    for (const f of files.keys()) if (!files.used.has(f)) return null;
    return sends.length > 0 ? sends : null;
  } catch (err) {
    if (err instanceof Unsupported) return null;
    throw err;
  }
}

const cache = new WeakMap();

/** `parseAgentSends` for a bash tool call's args, memoised per args object. */
export function agentSendsForCall(toolName, args) {
  if ((toolName || "").toLowerCase() !== "bash" || !args || typeof args !== "object") return null;
  if (cache.has(args)) return cache.get(args);
  const sends = parseAgentSends(args.command);
  cache.set(args, sends);
  return sends;
}

/** Does a send call's output say every message went through? `pru send`
 *  prints one "✓ message sent to ..." line each; callers often trim it
 *  with `| tail -1` or drop it with `>/dev/null`. */
export function agentSendSucceeded(result) {
  if (!result || result.isError) return false;
  const text = typeof result.content === "string" ? result.content : "";
  return text
    .split("\n")
    .filter((l) => l.trim())
    .every((l) => /^✓ message sent to /.test(l.trim()));
}

const filesCache = new WeakMap();

/** Files a bash call writes with `cat > FILE <<'EOF'`, whatever else it
 *  does, so a later `pru send --message-file FILE` can show the brief.
 *  Memoised per args object. */
export function briefFilesWritten(args) {
  if (!args || typeof args !== "object" || typeof args.command !== "string") return null;
  if (filesCache.has(args)) return filesCache.get(args);
  let out = null;
  if (/<</.test(args.command)) {
    try {
      let words = [];
      let redirs = [];
      const end = () => {
        const heredoc = redirs.find((r) => r.heredoc !== undefined);
        const outs = redirs.filter((r) => r.op === ">" && r.fd === "");
        if (words.length === 1 && words[0].value === "cat" && heredoc && outs.length === 1) {
          (out ??= new Map()).set(outs[0].target, heredoc.heredoc);
        }
        words = [];
        redirs = [];
      };
      for (const t of tokenize(args.command)) {
        if (t.type === "word") words.push(t);
        else if (t.type === "redir") redirs.push(t);
        else end();
      }
      end();
    } catch (err) {
      if (!(err instanceof Unsupported)) throw err;
    }
  }
  filesCache.set(args, out);
  return out;
}
