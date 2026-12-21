/** Persistent agent state. Every agent belongs to exactly one project. */
export interface AgentConfig {
  id: string;
  name: string;
  /** Name of the owning Project (required). Defaults to "scratchpad" when the
   *  user hasn't explicitly picked one. */
  projectName: string;
  /** Absolute path to the agent's working directory. For an agent in a
   *  project with a repo, this is a git worktree on branch `agent/<slug>`.
   *  For the scratchpad / bare project, this is a plain directory. */
  worktreePath: string;
  /** Git branch the worktree is checked out on, or null for bare projects
   *  with no git repo yet. */
  branchName: string | null;
  /** Absolute path to the agent's session directory (pi JSONL session files). */
  sessionDir: string;
  state: AgentState;
  createdAt: string;
  lastActivity: string;
  model: string | null;
  thinkingLevel: string;
  /** Accumulated usage across all turns. */
  usage: AgentUsage;
  /** Last fatal error message if state is "error"; null otherwise. */
  errorMessage?: string | null;
  /** Agent ID this one was forked from, if any. Used for tree visualization
   *  so the sidebar can show fork relationships (`agentA → forked-from-agentB`).
   *  Null for top-level agents created via `pru launch` or @-mention. */
  parentAgentId?: string | null;
  /** Agent ID that launched this one (`pru launch` run from inside that
   *  agent). The sidebar nests an agent under its launcher. Null when a
   *  person created it. A handoff moves this along with the work: the
   *  successor takes over both the outgoing agent's launcher and the agents
   *  it launched. */
  launchedBy?: string | null;
  /** Whether the user has archived this agent. Archived agents remain
   *  fully functional and on disk; the dashboard hides them from the
   *  default sidebar listing unless "show archived" is toggled on. */
  archived?: boolean;
  /** Set true by graceful shutdown when the agent was actively `running`
   *  (mid-turn) at the moment the server went down. resumeAll() reads it
   *  to auto-continue the interrupted turn on the next boot, then clears
   *  it. Without this, a server restart aborts the agent's in-flight
   *  command and the agent silently stalls at `waiting_input`. */
  interruptedTurn?: boolean;
}

export interface AgentUsage {
  /** Total cost in USD. */
  costUsd: number;
  /** Total tokens (input + output + cache read + cache write). */
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Number of assistant turns completed. */
  turns: number;
}

export function emptyUsage(): AgentUsage {
  return {
    costUsd: 0,
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    turns: 0,
  };
}

export type AgentState =
  /** Setting up the session (initial start, not yet ready for input). */
  | "starting"
  /** Currently cloning a git repo into the workdir. */
  | "cloning"
  /** Agent is actively processing a prompt. */
  | "running"
  /** Session is ready but no user prompts have been sent yet. */
  | "idle"
  /** Agent finished its last turn and is waiting for the user to reply. */
  | "waiting_input"
  /** Agent was manually stopped by the user. Stays down across server
   *  restarts until explicitly resumed. */
  | "stopped"
  /** Agent was stopped by a graceful server shutdown, NOT by the user.
   *  resumeAll() restarts agents in this state on the next server startup
   *  (unlike "stopped", which stays down). */
  | "shutdown"
  /** Fatal error during startup or in-flight (see `errorMessage`). */
  | "error";

/** Top-level pirouette state persisted to disk. */
export interface PirouetteState {
  agents: Record<string, AgentConfig>;
  projects: Record<string, ProjectConfig>;
}

/** A project groups 0..N agents that share a filesystem location (repo).
 *  The scratchpad project exists by default for agents that don't need
 *  a dedicated repo context. */
export interface ProjectConfig {
  /** Unique, filesystem-safe name. Used as an id throughout the API. */
  name: string;
  /** Optional HTTPS/SSH git remote. If set, the repo is cloned on project
   *  creation. If null, the project has a bare workspace (no git) that can
   *  be `git init`'d later by an agent. */
  repoUrl: string | null;
  /** Absolute path to the project's main repo/dir on disk. */
  repoPath: string;
  /** Where this project's per-agent worktrees live. Typically a sibling of
   *  repoPath so pip/npm/pytest don't scan agent branches by mistake. */
  worktreesDir: string;
  /** Default branch of the repo (for worktree base ref). Null if no repo. */
  defaultBranch: string | null;
  createdAt: string;
}

/** Name of the auto-created project used when the user doesn't specify one. */
export const DEFAULT_PROJECT_NAME = "scratchpad";

/** One fast-mode badge reading, mirrored from a provider's `pi:fast-mode`
 *  event bus channel (pi-cas-provider/src/badge.ts, pi-hawk-provider).
 *
 *    - `intent`  : whether fast tier is being requested (for `model`, when
 *                  present; otherwise the provider-wide toggle itself).
 *    - `actual`  : what the API actually engaged on that turn.
 *    - `model`   : model the reading is about. Absent on toggle-level events
 *                  emitted by the `/fast on|off` command.
 */
export interface FastModeState {
  intent: boolean;
  actual?: "on" | "off" | "cooldown";
  model?: string;
}

/** Fast-mode badge state for the whole server, split by model.
 *
 *  The fast-mode *toggle* is provider-wide (one shared ResourceLoader /
 *  provider instance across all agents) but whether it takes effect is
 *  per-model, and providers emit an event on every request they route. A
 *  single last-write-wins value therefore ends up describing whichever model
 *  ran last — usually not the agent you're looking at. See
 *  `src/server/fast-mode.ts`. */
export interface FastModeSnapshot {
  /** Latest toggle-level reading (an event with no model). Null until a
   *  fast-mode-capable provider reports in. Used as the fallback for models
   *  that haven't run a turn yet. */
  global: FastModeState | null;
  /** Latest per-request reading per model, keyed by bare model id (provider
   *  prefix stripped, lowercased — see `normalizeFastModeModelId`). */
  byModel: Record<string, FastModeState>;
}

/** Envelope sent over WebSocket to clients (server → client). */
export type WsEnvelope =
  | { kind: "agent_event"; agentId: string; event: NormalizedEvent }
  | { kind: "agent_state_change"; agentId: string; state: AgentState }
  | { kind: "agents_list"; agents: AgentConfig[] }
  | { kind: "agent_created"; agent: AgentConfig }
  /** Metadata-only update to an existing agent (e.g. archive/unarchive).
   *  The client merges `agent` into its local record. */
  | { kind: "agent_updated"; agentId: string; agent: AgentConfig & { running?: boolean } }
  | { kind: "agent_removed"; agentId: string }
  | { kind: "agent_session_reset"; agentId: string }
  /** The agent's chat was rolled back to an earlier message
   *  (POST /api/agents/:id/rollback); clients refetch its history. */
  | { kind: "agent_rolled_back"; agentId: string }
  | { kind: "projects_list"; projects: ProjectConfig[] }
  | { kind: "project_created"; project: ProjectConfig }
  | { kind: "project_removed"; projectName: string }
  | { kind: "error"; message: string }
  /** A pi extension (most notably pi-cas-provider's AskUserQuestion bridge)
   *  asked the host UI to prompt the user. The client renders a modal and
   *  posts back an extension_ui_response (or extension_ui_cancel). Servers
   *  re-broadcast all pending requests to newly-connected clients so a
   *  refresh or zero-clients-at-fire-time doesn't strand the agent. */
  | { kind: "extension_ui_request"; agentId: string; request: ExtensionUIRequest }
  /** Server tells clients to close a previously-broadcast request modal —
   *  either because another client already answered (first-response-wins)
   *  or because the underlying tool was cancelled (AbortSignal). */
  | { kind: "extension_ui_cancel"; agentId: string; requestId: string }
  /** Fire-and-forget notification surfaced from an extension. Maps to
   *  ExtensionUIContext.notify(). */
  | {
      kind: "extension_ui_notify";
      agentId: string;
      message: string;
      notifyType?: "info" | "warning" | "error";
    }
  /** A desktop notification requested via POST /api/agents/:id/notify
   *  (`pru notify`). Dashboards fire it as a browser Notification when
   *  the user has notifications on; clicking opens `url` if given, else
   *  selects the agent. */
  | {
      kind: "agent_notify";
      agentId: string;
      title: string;
      body: string;
      url?: string;
    }
  /** Persistent status line set by an extension (e.g. badge in the agent
   *  header). `text === null` clears the slot. Maps to setStatus(). */
  | {
      kind: "extension_ui_status";
      agentId: string;
      statusKey: string;
      statusText: string | null;
    }
  /** A widget an extension pinned above/below the editor (setWidget()),
   *  pre-rendered into styled spans by widget-render.ts. `widget === null`
   *  clears the slot. Re-broadcast to newly-connected clients so a refresh
   *  doesn't lose widgets that were set earlier in the session. */
  | {
      kind: "extension_ui_widget";
      agentId: string;
      widgetKey: string;
      widget: AgentWidget | null;
    }
  /** Fast-mode badge state (a provider's `pi:fast-mode` channel), keyed by
   *  model so each agent's badge is independent. Broadcast whenever it
   *  changes, and primed on connect. An empty snapshot means no
   *  fast-mode-capable provider has reported in yet (badge stays hidden). */
  | { kind: "fast_mode"; snapshot: FastModeSnapshot }
  /** How many watches (`pru watch`) each agent is waiting on, keyed by
   *  agent id; agents with none are left out. Sent whole on connect and
   *  whenever a count changes. */
  | { kind: "agent_watches"; counts: Record<string, number> }
  /** Content hash of the dashboard files on disk. Sent on connect and
   *  whenever an update replaces them; a tab whose version differs from
   *  the one it loaded offers a reload. */
  | { kind: "ui_version"; version: string }
  /** The agent's needs document (agent-needs.ts): what it needs from the
   *  user right now. Sent for every agent with one on connect, and whenever
   *  a file changes; `markdown` is empty when the agent needs nothing. */
  | { kind: "agent_needs"; agentId: string; markdown: string; updatedAt: string | null }
  /** The agent's summary document: what it is doing and what it has found
   *  that the user hasn't seen. Same shape and lifecycle as agent_needs. */
  | { kind: "agent_summary"; agentId: string; markdown: string; updatedAt: string | null };

/** Envelope sent over WebSocket from a client to the server. Kept separate
 *  from WsEnvelope so the server can validate the smaller, narrower union
 *  on the inbound path. */
export type ClientWsEnvelope =
  | {
      kind: "extension_ui_response";
      agentId: string;
      requestId: string;
      /** The user's answer. Shape depends on the originating request method:
       *    - select (single):   string  (chosen label)
       *    - select (multi):    string[] (chosen labels)
       *    - confirm:           boolean
       *    - input:             string
       *  Server is responsible for matching shape against the pending
       *  request's method. */
      value: string | string[] | boolean;
    }
  | { kind: "extension_ui_cancel"; agentId: string; requestId: string };

/** Payload describing an extension's prompt-the-user request. The
 *  discriminant is `method`. Pi's ExtensionUIContext has more methods
 *  (`custom`, `editor`, etc.) but those are TUI-only and not surfaced here. */
export type ExtensionUIRequest =
  | {
      requestId: string;
      method: "select";
      title: string;
      options: Array<{ label: string; description?: string }>;
      multi?: boolean;
    }
  | {
      requestId: string;
      method: "confirm";
      title: string;
      message?: string;
    }
  | {
      requestId: string;
      method: "input";
      title: string;
      placeholder?: string;
    };

/** Where a widget sits relative to the input editor. Mirrors pi's
 *  `WidgetPlacement`. */
export type WidgetPlacement = "aboveEditor" | "belowEditor";

/** One styled run of text inside a widget line. `color` / `bg` are pi
 *  *semantic* theme names (`accent`, `success`, `dim`, …), not RGB — the
 *  dashboard maps them onto whichever base16 palette the user picked.
 *  Absent means "inherit the surrounding text color". */
export interface WidgetSpan {
  text: string;
  color?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
}

/** A widget as broadcast to clients: one entry per `setWidget` key, its
 *  content already rendered to lines of styled spans. */
export interface AgentWidget {
  key: string;
  placement: WidgetPlacement;
  lines: WidgetSpan[][];
}

export interface NormalizedEvent {
  type: string;
  [key: string]: unknown;
}

/** Request body for POST /api/agents. */
export interface CreateAgentRequest {
  /** Required unless `autoNameFrom` is given. */
  name?: string;
  /** Let the chat's model name it from this text (its first message). Only
   *  used when `name` is absent. */
  autoNameFrom?: string;
  /** Which project this agent belongs to. Defaults to `scratchpad`. */
  projectName?: string;
  model?: string;
  thinkingLevel?: string;
  /** Agent (id or name) whose shell is creating this one. `pru launch`
   *  fills it in; an unknown or ambiguous ref is ignored. */
  launchedBy?: string;
  /** Agent (id or name) to nest the new agent under in the sidebar, when
   *  that is not the launcher: e.g. a captain starting crew for another
   *  captain. Defaults to `launchedBy`. Unlike `launchedBy`, an unknown or
   *  ambiguous ref fails the request. Doesn't change who signs `message`. */
  under?: string;
  /** First message, delivered as soon as the session is up. Sent as the
   *  launching agent when `launchedBy` names one, else as the user. The
   *  response comes back once the agent has it (its turn has started). */
  message?: string;
}

/** Request body for POST /api/projects. */
export interface CreateProjectRequest {
  name: string;
  repoUrl?: string;
}

/** Request body for DELETE /api/agents/:id. */
export interface DeleteAgentOptions {
  /** If true, also delete the worktree directory on disk. Default false. */
  deleteWorktree?: boolean;
  /** If true, also delete session files on disk. Default false. */
  deleteSessions?: boolean;
}

/** Request body for DELETE /api/projects/:name. */
export interface DeleteProjectOptions {
  /** If true, also rm -rf the project's repo + worktrees. Default false. */
  deleteRepo?: boolean;
  /** If true, the request fails if the project has active agents. Default true. */
  requireEmpty?: boolean;
}

/** Request body for POST /api/agents/:id/message. */
export interface SendMessageRequest {
  message: string;
  /** How to deliver this message when the agent is currently streaming.
   *  Ignored if the agent is idle (a new turn always starts via `prompt`).
   *    - `"steer"` (default) — interrupt the current turn, deliver as
   *      a new user prompt. Matches pi's TUI default.
   *    - `"followUp"` — queue, deliver after the current turn ends.
   *  Both produce `queue_update` events while the queue is non-empty. */
  mode?: "steer" | "followUp";
  /** Image attachments. Forwarded into pi's `session.prompt({images})`
 *  so the model sees them as part of this user message. */
  images?: InboundImage[];
  /** Id (or unique name) of the agent sending this. `pru send` sets it
   *  when run from inside an agent. The message is then delivered as an
   *  agent message — labelled with the sender, not shown as the user —
   *  instead of a user message. Unknown senders are rejected (400). */
  from?: string;
}

/** What an interrupt actually cancelled. Mirrors the things pi's TUI
 *  binds Escape to, in priority order. */
export type InterruptTarget = "turn" | "compaction" | "bash";

/** Result of POST /api/agents/:id/interrupt. */
export interface InterruptResult {
  /** True if anything was actually in flight and got cancelled. */
  interrupted: boolean;
  /** Which in-flight operations were cancelled (possibly several). */
  cancelled: InterruptTarget[];
  /** Queued steering / follow-up messages that were dropped as part of the
   *  interrupt. The dashboard restores these into the composer, matching
   *  pi's TUI (Escape puts queued text back in the editor). */
  cleared: { steering: string[]; followUp: string[] };
  /** False when `session.abort()` didn't reach idle within the timeout.
   *  The abort signal is still fired; we just stopped waiting. */
  settled: boolean;
}

/** A chat message formatted for the frontend. */
export interface ChatMessage {
  role: "user" | "assistant" | "thinking" | "tool" | "tool_result" | "system";
  content: string;
  ts: number;
  toolName?: string;
  toolCallId?: string;
  toolStatus?: "running";
  args?: Record<string, unknown>;
  isError?: boolean;
  /** Inline image attachments. Currently populated for user messages
   *  (pasted/dropped into the dashboard input) and tool_result messages
   *  whose pi content blocks include images. We send them inline as
   *  data URIs so the dashboard can render them with no extra fetches
   *  -- same way pi's JSONL session file stores them. Cap at
   *  MAX_IMAGES_PER_MESSAGE * MAX_IMAGE_BYTES on the inbound side. */
  images?: ChatImage[];
  /** On a `user` row: set when another agent sent it rather than the
   *  user. `content` is then the sender's text without the header the
   *  model sees. */
  from?: { id: string; name: string };
  /** On a `user` row: set when a fired watch (`pru watch`) sent it.
   *  `content` is the message without the header the model sees. */
  watch?: { id: string; kind: string; summary: string };
  /** On a `system` error row: the provider refused the turn (as opposed to
   *  a transient API error). The dashboard offers a rollback on these. */
  blocked?: boolean;
}

/** A single image attachment formatted for the frontend. */
export interface ChatImage {
  /** `data:<mime>;base64,<bytes>` ready to drop into an <img src=...>.
   *  Set on live events; history uses `url` instead. */
  dataUrl?: string;
  /** Same-origin URL the image is served from (`/api/agents/<id>/images/<key>`),
   *  used by history so images aren't inlined in every refetch. */
  url?: string;
  /** Same as the mime portion of dataUrl, broken out for the renderer
   *  (which uses it to label tool-result images and pick a placeholder
   *  icon for unsupported types). */
  mimeType: string;
}

/** Inbound image attachment on POST /api/agents/:id/message. The data
 *  field is a base64-encoded image; mimeType is the source mime type. */
export interface InboundImage {
  data: string;
  mimeType: string;
}
