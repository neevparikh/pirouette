/** The "needs" document: one markdown file per agent saying what it needs
 *  from the user right now (decisions, approvals, permissions, information
 *  only they have). The dashboard shows it live in a panel beside the chat.
 *
 *  # Why
 *
 *  Without it, what an agent is blocked on is scattered across the
 *  transcript, and the user ends up asking "so what do you need from me?"
 *  over and over. A single page the agent keeps rewriting, holding only
 *  what is open right now, can be read at a glance and gets sharper as the
 *  agent's questions do.
 *
 *  # How
 *
 *  Files live at `<dataDir>/needs/<agentId>.md`, outside the worktree so
 *  they never end up in a commit and so agents sharing a worktree (handoff)
 *  each have their own. The system prompt tells the agent its path
 *  ({@link needsGuidance}); it edits the file with its ordinary tools.
 *  {@link AgentNeedsStore} watches the directory and broadcasts the content
 *  whenever it changes. An empty or missing file means "nothing needed",
 *  and the panel hides. */

import { mkdirSync, readdirSync, rmSync, watch, type FSWatcher } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

/** Bigger than any page a person would read; past this we show the start
 *  and say it was cut, rather than shipping megabytes over every socket. */
export const NEEDS_MAX_BYTES = 64 * 1024;

/** Agent ids are short hex (randomUUID().slice(0, 8)); anything that isn't
 *  a plain token can't be one and must not become a path. */
const AGENT_ID_RE = /^[A-Za-z0-9_-]+$/;

export interface AgentNeeds {
  agentId: string;
  /** Empty when the agent needs nothing. */
  markdown: string;
  /** mtime of the file, ISO; null when there is no file. */
  updatedAt: string | null;
}

export interface AgentNeedsStoreOptions {
  dir: string;
  onChange: (needs: AgentNeeds) => void;
  log?: (message: string) => void;
  /** Coalesce the bursts of events one write produces. */
  debounceMs?: number;
}

export function needsDir(dataDir: string): string {
  return path.join(dataDir, "needs");
}

export class AgentNeedsStore {
  private readonly dir: string;
  private readonly onChange: (needs: AgentNeeds) => void;
  private readonly log: (message: string) => void;
  private readonly debounceMs: number;
  private readonly current = new Map<string, AgentNeeds>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private watcher: FSWatcher | null = null;

  constructor(opts: AgentNeedsStoreOptions) {
    this.dir = opts.dir;
    this.onChange = opts.onChange;
    this.log = opts.log ?? (() => {});
    this.debounceMs = opts.debounceMs ?? 100;
  }

  pathFor(agentId: string): string {
    if (!AGENT_ID_RE.test(agentId)) throw new Error(`invalid agent id for needs file: ${agentId}`);
    return path.join(this.dir, `${agentId}.md`);
  }

  /** Create the directory, read what is already there and start watching. */
  async start(): Promise<void> {
    mkdirSync(this.dir, { recursive: true });
    this.watcher = watch(this.dir, (_event, filename) => {
      const id = filename ? agentIdOf(filename.toString()) : null;
      if (id) this.schedule(id);
    });
    this.watcher.on("error", (err) => this.log(`[needs] watcher error: ${err.message}`));
    for (const name of readdirSync(this.dir)) {
      const id = agentIdOf(name);
      if (id) await this.refresh(id);
    }
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  /** Every agent with something open — the prime for a new client. */
  snapshot(): AgentNeeds[] {
    return [...this.current.values()].filter((n) => n.markdown !== "");
  }

  get(agentId: string): AgentNeeds {
    return this.current.get(agentId) ?? { agentId, markdown: "", updatedAt: null };
  }

  /** Forget an agent's needs and delete its file (agent removed). */
  remove(agentId: string): void {
    if (!AGENT_ID_RE.test(agentId)) return;
    try {
      rmSync(this.pathFor(agentId), { force: true });
    } catch (err) {
      this.log(`[needs] could not delete needs file for ${agentId}: ${(err as Error).message}`);
    }
    if (this.current.has(agentId)) {
      this.current.delete(agentId);
      this.onChange({ agentId, markdown: "", updatedAt: null });
    }
  }

  private schedule(agentId: string): void {
    const prev = this.timers.get(agentId);
    if (prev) clearTimeout(prev);
    this.timers.set(
      agentId,
      setTimeout(() => {
        this.timers.delete(agentId);
        void this.refresh(agentId);
      }, this.debounceMs),
    );
  }

  /** Re-read one agent's file and broadcast if it changed. */
  async refresh(agentId: string): Promise<void> {
    const next = await readNeeds(this.pathFor(agentId), agentId, this.log);
    const prev = this.get(agentId);
    if (prev.markdown === next.markdown) {
      if (next.markdown !== "") this.current.set(agentId, next);
      return;
    }
    if (next.markdown === "") this.current.delete(agentId);
    else this.current.set(agentId, next);
    this.onChange(next);
  }
}

function agentIdOf(filename: string): string | null {
  if (!filename.endsWith(".md")) return null;
  const id = filename.slice(0, -3);
  return AGENT_ID_RE.test(id) ? id : null;
}

async function readNeeds(
  file: string,
  agentId: string,
  log: (message: string) => void,
): Promise<AgentNeeds> {
  try {
    const [buf, st] = await Promise.all([readFile(file), stat(file)]);
    let markdown = buf.subarray(0, NEEDS_MAX_BYTES).toString("utf8");
    if (buf.length > NEEDS_MAX_BYTES) markdown += "\n\n*(cut off: the file is over 64 KB)*";
    markdown = markdown.trim() === "" ? "" : markdown;
    return { agentId, markdown, updatedAt: st.mtime.toISOString() };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      log(`[needs] could not read ${file}: ${(err as Error).message}`);
    }
    return { agentId, markdown: "", updatedAt: null };
  }
}

/** System-prompt section telling the agent where its needs file is and
 *  how to keep it. */
export function needsGuidance(file: string): string {
  return [
    "## What you need from the user",
    "",
    `The file \`${file}\` is shown to the user in a panel beside this chat, and the panel`,
    "updates the moment you change the file. Use it for whatever you need from the user right",
    "now: decisions, approvals, permissions or logins, information only they have, things to",
    "review. They read that one page instead of scrolling the chat for your questions.",
    "",
    "- It holds only what you need right now. When the user answers something, or it stops",
    "  mattering, delete it from the file. Never keep a record of earlier decisions, answered",
    "  questions, progress or a changelog in it; the chat already has those.",
    "- Keep refining it. Rewrite items as your understanding improves: sharpen a question,",
    "  add or drop options, fold two items into one. It should always read as a fresh page.",
    "- Give each item enough context to answer without reading the chat: what is being",
    "  decided and why it matters, the options, what you recommend, and what you will do if",
    "  the user doesn't say. Put the most blocking item first.",
    "- Write it in Markdown, with your normal file tools. Keep it short.",
    "- When you need nothing from the user, empty the file. The panel then disappears.",
    "- The panel doesn't notify the user. When you add something that blocks you, say so in",
    "  chat as well, briefly; don't repeat the whole page there.",
  ].join("\n");
}
