// Pirouette web dashboard — ES module.
//
// State layout:
//   - `agents` and `projects` are the source of truth (refreshed via WS)
//   - `selectedAgentId` drives the chat view
//   - `selectedProjectName` drives the "default project for @<newname> creates"
//     (always set: defaults to scratchpad if nothing else is picked)
//   - Pure rendering helpers live in render.js / transcript.js

import {
  clampSidebarWidth,
  describeToolCall,
  escHtml,
  formatDocumentTitle,
  isAwaitingWatch,
  pickFastModeState,
  relTime,
  shortenPath,
  shouldStickToBottom,
  nextFollowState,
  SIDEBAR_DEFAULT_WIDTH,
} from "./render.js";
import {
  addPendingMessage,
  dropPendingMessages,
  initialTranscriptState,
  pendingAfterHistory,
  reduceEvent,
  renderThinkingBody,
  renderTranscriptBlocks,
  hidesAnything,
  VIEW_KINDS,
  OLDER_KEY,
  STREAMING_THINKING_KEY,
} from "./transcript.js";
import { renderMessageMarkdown } from "./message-markdown.js";
import { appendQuote, installQuoteReply } from "./quote-reply.js";
import { syncMessagePreviews } from "./message-preview.js";
import { ancestorIds, buildAgentForest, descendants, flattenTree, nestedAgents } from "./agent-tree.js";
import { ExtensionUISurface } from "./extension-ui.js";
import { SidePanel } from "./side-panel.js";
import { VimMode } from "./vim.js";
import { escapeAction } from "./keys.js";
import { adjacent, createPassageCursor, shortcutAction, SHORTCUT_HELP } from "./shortcuts.js";
import { createInputLog, describeInputEvent, formatInputLog, INPUT_LOG_EVENTS } from "./input-log.js";
import {
  attachmentKind,
  extractEmbeddedImages,
  formatBytes,
  MAX_UPLOAD_BYTES,
  uploadFile,
  withAttachmentNote,
} from "./attachments.js";
import { initHostCommands } from "./host-commands.js";

// Resource errors do not bubble. Capture them for dynamically rendered
// thumbnails instead of embedding handlers that would require unsafe-inline.
document.addEventListener("error", (event) => {
  if (event.target instanceof HTMLImageElement && event.target.closest(".pi-image-strip")) {
    event.target.closest("a")?.style.setProperty("display", "none");
  }
}, true);

// --- state ---

let agents = [];
/** agentId -> number of watches (`pru watch`) it is waiting on. */
let watchCounts = {};
let projects = [];
let selectedAgentId = null;
let selectedProjectName = "scratchpad"; // updated once the projects_list arrives

// The selected chat lives in the URL hash (`#agent=<id>`) so a reload, or a
// copied link, reopens it. The hash is read before the agent list arrives,
// so the id waits in `pendingHashAgentId` until the first `agents_list`.
function agentIdFromHash() {
  return new URLSearchParams(location.hash.slice(1)).get("agent") || null;
}

function writeAgentHash(id) {
  const params = new URLSearchParams(location.hash.slice(1));
  if (id) params.set("agent", id);
  else params.delete("agent");
  const hash = params.toString();
  if (hash === location.hash.slice(1)) return;
  // replaceState, not location.hash: switching chats shouldn't pile up
  // back-button entries, and it doesn't fire `hashchange`.
  history.replaceState(
    history.state,
    "",
    `${location.pathname}${location.search}${hash ? `#${hash}` : ""}`,
  );
}

let pendingHashAgentId = agentIdFromHash();

/** Collapsed project sections in the sidebar, persisted via localStorage. */
const collapsedProjects = new Set(
  JSON.parse(localStorage.getItem("pirouette-collapsed-projects") || "[]"),
);

/** Chats in the sidebar whose launched (or forked) chats are showing. A chat
 *  with chats under it starts collapsed; opening it is remembered here. */
const expandedAgents = new Set(
  JSON.parse(localStorage.getItem("pirouette-expanded-agents") || "[]"),
);

/** Whether archived chats are shown in the sidebar. Archived chats are
 *  hidden by default; toggled via the "show archived" button. Persisted. */
let showArchived = localStorage.getItem("pirouette-show-archived") === "1";

/** @type {Record<string, import("./transcript.js").TranscriptState>} */
const transcriptByAgent = {};
/** @type {Record<string, boolean>} */
const historyLoaded = {};
/** Index of the first message rendered for each agent. Long chats open on
 *  their last TRANSCRIPT_WINDOW messages; scrolling near the top (or the
 *  "earlier messages" button) renders more. Rendering, laying out and
 *  measuring thousands of rows made opening a big chat take most of a
 *  second, and every later re-render paid for them again. */
const windowStartByAgent = {};
const TRANSCRIPT_WINDOW = 150;
/** Cached live stats per agent (pi footer data). @type {Record<string, object>} */
const statsByAgent = {};

/** Global "show raw markdown" toggle. When true, every assistant message
 *  renders as plain escaped source instead of rendered HTML. Persisted
 *  across reloads via localStorage `pirouette-raw-view`. */
let rawView = localStorage.getItem("pirouette-raw-view") === "1";

/** Which kinds of row the transcript shows (see TranscriptView). Global
 *  across agents; the hidden kinds persist in localStorage
 *  `pirouette-view-hidden`. */
const transcriptView = { thinking: true, tools: true, interim: true };
try {
  const hidden = JSON.parse(localStorage.getItem("pirouette-view-hidden") || "[]");
  for (const kind of VIEW_KINDS) if (hidden.includes(kind)) transcriptView[kind] = false;
} catch {
  // Unreadable preference: show everything.
}

/** Latest fast-mode badge snapshot from the server's `fast_mode` WS envelope
 *  (mirrored from a provider's `pi:fast-mode` channel).
 *
 *  Keyed by model rather than a single global value: one provider instance
 *  serves every agent, so the badge has to be looked up for the selected
 *  agent's model or it just shows whichever model made the most recent
 *  request — a concurrent agent, or auto-mode's per-tool-call classifier.
 *  @type {{global: FastModeState | null, byModel: Record<string, FastModeState>}}
 *  @typedef {{intent: boolean, actual?: "on"|"off"|"cooldown", model?: string}} FastModeState */
let fastModeSnapshot = { global: null, byModel: {} };

/** How to deliver the next message when the agent is currently streaming.
 *  "steer" = interrupt (pi's TUI default). "followUp" = queue for after
 *  the current turn ends. The toggle button only shows while streaming. */
let sendMode = /** @type {"steer" | "followUp"} */ (
  localStorage.getItem("pirouette-send-mode") === "followUp" ? "followUp" : "steer"
);
/** Expansion is per agent: index-based user/thinking keys can repeat in chats. */
const expandedItemsByAgent = new Map();
function expandedItemsFor(agentId = selectedAgentId) {
  if (!expandedItemsByAgent.has(agentId)) expandedItemsByAgent.set(agentId, new Set());
  return expandedItemsByAgent.get(agentId);
}
/** @type {Record<string, {tool: string, subtitle?: string, since: number}>} */
const currentActivity = {};
/** Bash tool calls in flight per agent (tool call ids), for the header's
 *  "background" pill. Seeded from the server when a chat is opened, since
 *  a command that started before the page loaded sent its start event to
 *  nobody. */
/** @type {Record<string, Set<string>>} */
const runningBashByAgent = {};
function runningBashCount(agentId) {
  return runningBashByAgent[agentId]?.size ?? 0;
}
let activityTimer = null;

let ws = null;
let reconnectTimer = null;
// Set once the first socket opens. Any later open is a reconnect, and the
// events broadcast while we were disconnected (laptop asleep, network
// blip) are gone, so the next agents_list triggers a resync.
let wsEverConnected = false;
let resyncOnAgentsList = false;
// Theme state is owned by localStorage (`pirouette-theme-{light,dark,mode}`)
// and applied as a class on <html>. The synchronous bootstrap.js script
// sets the initial class before this module loads; we only need
// to re-apply on user action or OS-preference change.

// --- elements ---

const $agentList = document.getElementById("agent-list");
const $agentName = document.getElementById("agent-name");
const $agentTitle = document.getElementById("agent-title");
const $agentStatus = document.getElementById("agent-status");
// v0.13.8: identity (left) + tokens+model (right) live on a single
// footer row. The earlier #agent-model-line is gone; renderAgentHeader
// concatenates the stats string and the model string into
// #agent-stats-line directly.
const $agentInfo = document.getElementById("agent-info-line");
const $agentStats = document.getElementById("agent-stats-line");
const $messages = document.getElementById("messages");
const $input = document.getElementById("message-input");
const $sendBtn = document.getElementById("send-btn");
const $sendModeBtn = document.getElementById("send-mode-btn");
const $queueStrip = document.getElementById("queue-strip");
const $attachmentStrip = document.getElementById("attachment-strip");
const $attachBtn = document.getElementById("attach-btn");
const $attachInput = document.getElementById("attach-input");
const $inputBar = document.getElementById("input-bar");
const $newProjectBtn = document.getElementById("new-project-btn");
const $projModal = document.getElementById("new-project-modal");
const $projModalName = document.getElementById("proj-modal-name");
const $projModalRepo = document.getElementById("proj-modal-repo");
const $projModalCancel = document.getElementById("proj-modal-cancel");
const $projModalCreate = document.getElementById("proj-modal-create");
const $themeBtn = document.getElementById("theme-btn");
const $themePicker = document.getElementById("theme-picker");
const $themeSearch = document.getElementById("theme-search");
const $themeReset = document.getElementById("theme-reset");
const $themeList = document.getElementById("theme-list");
const $interruptBtn = document.getElementById("agent-interrupt-btn");
const $backgroundBtn = document.getElementById("agent-background-btn");
const $stopBtn = document.getElementById("agent-stop-btn");
const $resumeBtn = document.getElementById("agent-resume-btn");
const $deleteBtn = document.getElementById("agent-delete-btn");
const $forkBtn = document.getElementById("agent-fork-btn");
const $rawBtn = document.getElementById("agent-raw-btn");
const $vimLabel = document.getElementById("vim-mode-label");
const $vimToggle = document.getElementById("vim-toggle-btn");
const $fastModeBadge = document.getElementById("fast-mode-badge");
const $mentionPopup = document.getElementById("mention-popup");
const $slashPopup = document.getElementById("slash-popup");
const $modelBtn = document.getElementById("agent-model-btn");
const $modelPicker = document.getElementById("model-picker");
const $modelSearch = document.getElementById("model-search");
const $modelList = document.getElementById("model-list");
const $thinkingBtn = document.getElementById("agent-thinking-btn");
const $thinkingPicker = document.getElementById("thinking-picker");
const $viewBtn = document.getElementById("agent-view-btn");
const $viewPicker = document.getElementById("view-picker");
const $thinkingList = document.getElementById("thinking-list");

// --- extension UI modal (AskUserQuestion etc.) ---
//
// Routed from server-side ExtensionUIContext primitives over WS. See
// src/server/pirouette-ui-context.ts and the extension_ui_request case
// in handleWsMessage(). One modal at a time, per-agent queue.
const $extUiModal = document.getElementById("extension-ui-modal");
const $extUiTitle = document.getElementById("ext-ui-title");
const $extUiAgentLabel = document.getElementById("ext-ui-agent-label");
const $extUiMessage = document.getElementById("ext-ui-message");
const $extUiBody = document.getElementById("ext-ui-body");
const $extUiCancel = document.getElementById("ext-ui-cancel");
const $extUiSubmit = document.getElementById("ext-ui-submit");

// --- extension notify / status surfaces ---
//
// The fire-and-forget half of the same bridge: `ctx.ui.notify()` becomes a
// toast in the deck overlaying the top of the transcript, `ctx.ui.setStatus()`
// becomes a pill in the agent header, and `ctx.ui.setWidget()` becomes a
// strip of monospace lines hugging the composer. Both are per agent — the surface only
// paints the selected one and queues the rest. See extension-ui.js.
const extensionUI = new ExtensionUISurface({
  toastHost: document.getElementById("extension-toasts"),
  statusHost: document.getElementById("extension-status"),
  widgetHost: document.getElementById("extension-widgets"),
  widgetHostBelow: document.getElementById("extension-widgets-below"),
  agentLabel: (agentId) => {
    const agent = agents.find((a) => a.id === agentId);
    return agent ? agent.name : agentId;
  },
});
// Queued notifications for a background agent show up as a dot in the
// chat list, so they aren't invisible until you happen to switch.
extensionUI.onChatListChange = () => renderAgentList();

// Each agent's summary and what it needs from you right now, shown beside
// the transcript.
const sidePanel = new SidePanel({
  panel: document.getElementById("side-panel"),
  button: document.getElementById("agent-needs-btn"),
  closeButtons: [...document.querySelectorAll(".side-panel-close")],
  resizer: document.getElementById("side-panel-resizer"),
  summary: {
    section: document.getElementById("summary-section"),
    body: document.getElementById("summary-body"),
    updated: document.getElementById("summary-updated"),
  },
  needs: {
    section: document.getElementById("needs-section"),
    body: document.getElementById("needs-body"),
    updated: document.getElementById("needs-updated"),
  },
  isWide: () => window.matchMedia("(min-width: 1024px)").matches,
  onChange: () => renderAgentList(),
});

// --- vim mode ---
//
// VimMode is a small modal-editing layer that wraps the textarea. When
// enabled it captures keydown events before the host's keydown handler so
// it can claim hjkl / w / e / etc. in normal mode. When disabled (default)
// it's a no-op and the textarea behaves as a normal browser input.
//
// We hook it up here at module scope so the rest of `sendMessage` /
// `closeMentionPopup` can reach into it via the `vim` reference.
const vim = new VimMode($input, {
  onModeChange: (mode, pending) => {
    // v0.13.7: dropped the `-- ... --` dashes (pi-cli style is just
    // `INSERT` / `NORMAL` / `VISUAL` uppercase). When vim is off the
    // label is empty; the host element sits on the input bar's top
    // border line and the bg-cutout effect just disappears.
    if (!vim.isEnabled()) {
      $vimLabel.textContent = "";
      return;
    }
    let label = "INSERT";
    let color = "text-base16-pink";
    if (mode === "normal") {
      label = "NORMAL";
      color = "text-base16-cyan";
    } else if (mode === "visual") {
      label = "VISUAL";
      color = "text-base16-purple";
    } else if (mode === "visual_line") {
      label = "VISUAL LINE";
      color = "text-base16-purple";
    } else if (mode === "insert") {
      label = "INSERT";
      color = "text-base16-pink";
    }
    if (pending) label = `${label} [${pending}]`;
    $vimLabel.textContent = label;
    $vimLabel.className = `text-[10px] font-mono ${color}`;
  },
  onEnter: () => {
    // Insert-mode Enter — send if there's text. Returning true tells
    // VimMode to preventDefault, which also stops the existing app.js
    // keydown handler (which would call sendMessage again).
    sendMessage();
    return true;
  },
  shouldSkip: () =>
    !$mentionPopup.classList.contains("hidden") || !$slashPopup.classList.contains("hidden"),
});

/** Model the fast-mode badge should describe: the selected agent's live
 *  model (so a mid-session `/model` switch is reflected) falling back to its
 *  configured one. Null when no agent is selected — the badge then shows the
 *  provider-wide toggle state. */
function selectedFastModeModel() {
  const agent = selectedAgentId ? agents.find((a) => a.id === selectedAgentId) : null;
  if (!agent) return null;
  const stats = statsByAgent[agent.id];
  return stats?.model?.id || agent.model || null;
}

/** Paint the fast-mode badge (↯) for the *selected agent's model*, mirroring
 *  pi-vim's glyph + color logic so both surfaces agree on intent vs. ground
 *  truth:
 *
 *    intent off                  → no glyph (hidden)
 *    intent on, actual "on"       → warning (engaged — premium pricing active)
 *    intent on, actual "off"      → dim     (API ran standard — no premium charge)
 *    intent on, actual "cooldown" → error   (extra-usage pool depleted)
 *    intent on, actual unknown    → muted   (requested, no turn yet)
 *
 *  Called on every header render as well as on `fast_mode` envelopes, since
 *  switching chats can change the answer without any new event arriving. */
function renderFastModeBadge() {
  if (!$fastModeBadge) return;
  const st = pickFastModeState(fastModeSnapshot, selectedFastModeModel());
  if (!st || !st.intent) {
    $fastModeBadge.classList.add("hidden");
    $fastModeBadge.textContent = "";
    $fastModeBadge.removeAttribute("title");
    return;
  }
  let color;
  let title;
  switch (st.actual) {
    case "on":
      color = "text-base16-yellow";
      title = "Fast mode engaged — premium pricing active";
      break;
    case "off":
      color = "text-base16-500";
      title = "Fast mode requested, but the API ran standard (no premium charge)";
      break;
    case "cooldown":
      color = "text-base16-red";
      title = "Fast mode on cooldown — extra-usage pool depleted";
      break;
    default:
      color = "text-base16-600";
      title = "Fast mode requested — awaiting next turn";
  }
  $fastModeBadge.className = `text-[10px] font-mono ${color}`;
  $fastModeBadge.textContent = "\u21af";
  // Prefer the model the reading is about; fall back to the agent's model so
  // a toggle-level reading still says which model it's being read for.
  const forModel = st.model || selectedFastModeModel();
  $fastModeBadge.title = forModel ? `${title} (${forModel})` : title;
}

function applyVimToggleStyle() {
  const on = vim.isEnabled();
  $vimToggle.textContent = `vim: ${on ? "on" : "off"}`;
  $vimToggle.className = on
    ? "px-1.5 py-0.5 rounded text-[10px] cursor-pointer bg-base16-blue/20 text-base16-blue"
    : "px-1.5 py-0.5 rounded text-[10px] cursor-pointer text-base16-500 hover:text-base16-700";
}

function setVimEnabled(enabled) {
  if (enabled) vim.enable();
  else vim.disable();
  localStorage.setItem("pirouette-vim-mode", enabled ? "1" : "0");
  applyVimToggleStyle();
}

$vimToggle.addEventListener("click", () => setVimEnabled(!vim.isEnabled()));

// --- font toggle ---
//
// Prose (messages, labels, the input box) is set in a serif by default,
// laid out by the browser. "mono" puts the whole dashboard back in the
// monospace font, with messages wrapped to terminal columns by pi-markdown.
// bootstrap.js applies the saved choice (`ui-mono` on <html>) before paint.
let monoFont = localStorage.getItem("pirouette-font") === "mono";
const $fontToggle = document.getElementById("font-toggle-btn");
function applyFontToggle() {
  document.documentElement.classList.toggle("ui-mono", monoFont);
  $fontToggle.textContent = `font: ${monoFont ? "mono" : "serif"}`;
}
$fontToggle.addEventListener("click", () => {
  monoFont = !monoFont;
  localStorage.setItem("pirouette-font", monoFont ? "mono" : "serif");
  applyFontToggle();
  renderMessages();
});
applyFontToggle();

// Restore preference on load. Default off so first-time users get a
// vanilla textarea. On narrow viewports (phones) we ignore a saved-on
// preference and force vim off — the modal editor is actively hostile on
// touch keyboards (no Esc, no easy modifiers, hjkl tiny). The user can
// still re-enable explicitly via the vim toggle button if they want.
function isMobileViewport() {
  return window.matchMedia("(max-width: 767.98px)").matches;
}

// --- browser notifications ---
//
// Standard Notification API (NOT Web Push). Fires while the dashboard
// tab is open (foreground or background). Doesn't fire when the tab is
// closed or the browser is killed — that requires Web Push + a service
// worker + server-side push delivery, which is its own project.
//
// Trigger: agent transitions from a running-ish state to `waiting_input`
// (the agent has produced its response and is waiting for you), OR to
// `error`. We don't fire if the tab is currently visible AND focused
// because the user can already see what's happening.
//
// Mobile note: iOS Safari only delivers notifications when the page is
// added to the home screen as a PWA. In a regular Safari tab the API
// exists but doesn't reliably fire. Android Chrome works in regular
// tabs.
const NOTIFY_PREF_KEY = "pirouette-notifications";
const $notifyBtn = document.getElementById("notify-btn");

function notificationsAvailable() {
  return typeof window !== "undefined" && "Notification" in window;
}

/** Which notifications this dashboard shows, from the sidebar's `notify`
 *  toggle (stored per browser):
 *    - "off":      none.
 *    - "requests": only ones an agent explicitly asks for (`pru notify`).
 *    - "all":      requests plus turn-end / error pings.
 *  The pref used to be on/off ("1"/"0"); "1" reads as "all" so anyone who
 *  had it on keeps what they had. */
function notifyMode() {
  const v = localStorage.getItem(NOTIFY_PREF_KEY);
  if (v === "1" || v === "all") return "all";
  if (v === "requests") return "requests";
  return "off";
}

function notificationsPermitted() {
  return notificationsAvailable() && Notification.permission === "granted";
}

/** Turn-end / error pings: only in "all" mode. */
function notificationsEnabled() {
  return notificationsPermitted() && notifyMode() === "all";
}

/** `pru notify` requests: in "requests" and "all" modes. */
function agentNotificationsEnabled() {
  return notificationsPermitted() && notifyMode() !== "off";
}

const NOTIFY_MODE_TITLES = {
  off: "Notifications off. Click to get notifications agents explicitly request (pru notify).",
  requests:
    "Notifying only when an agent explicitly asks (pru notify). Click to also notify when an agent finishes its turn.",
  all: "Notifying on agent requests and when an agent finishes its turn. Click to turn notifications off.",
};

function applyNotifyToggleStyle() {
  // Single-word label ("notify") with state expressed through color
  // and the title attribute. The earlier multi-word "notify: off" /
  // "notify: blocked" labels varied enough in width that, combined with
  // "pirouette" + "theme" in the same row, the group could overflow the
  // 256-px sidebar. Matches the pattern of the `raw` action pill.
  $notifyBtn.textContent = "notify";
  $notifyBtn.dataset.notifyMode = notifyMode();

  // Reset state classes each time — simpler than tracking what was
  // previously applied. Visual states: blue (all), yellow (requests
  // only), red (blocked at browser level), default-gray (off).
  $notifyBtn.classList.remove(
    "bg-base16-blue/20", "text-base16-blue",
    "bg-base16-yellow/20", "text-base16-yellow",
    "bg-base16-red/20", "text-base16-red",
    "bg-base16-300/40", "text-base16-500",
    "opacity-50", "cursor-not-allowed",
  );

  if (!notificationsAvailable()) {
    $notifyBtn.title = "Notification API not supported in this browser";
    $notifyBtn.classList.add("bg-base16-300/40", "text-base16-500", "opacity-50", "cursor-not-allowed");
    $notifyBtn.disabled = true;
    return;
  }
  if (Notification.permission === "denied") {
    $notifyBtn.title =
      "Browser blocked notifications. Re-enable in your browser settings, then click again.";
    $notifyBtn.classList.add("bg-base16-red/20", "text-base16-red");
    return;
  }
  const mode = notificationsPermitted() ? notifyMode() : "off";
  $notifyBtn.title = NOTIFY_MODE_TITLES[mode];
  if (mode === "all") {
    $notifyBtn.classList.add("bg-base16-blue/20", "text-base16-blue");
  } else if (mode === "requests") {
    $notifyBtn.classList.add("bg-base16-yellow/20", "text-base16-yellow");
  } else {
    $notifyBtn.classList.add("bg-base16-300/40", "text-base16-500");
  }
}

/** Cycle off → requests → all → off. */
async function toggleNotifications() {
  if (!notificationsAvailable()) return;
  if (Notification.permission === "denied") {
    // Browsers don't show the prompt again once denied — user must clear
    // the site setting in browser preferences. Tell them.
    alert(
      "Notifications were blocked for this site. To enable, open your browser's site settings for this URL and reset the notification permission.",
    );
    return;
  }
  const current = notificationsPermitted() ? notifyMode() : "off";
  const next = { off: "requests", requests: "all", all: "off" }[current];
  if (next === "off") {
    localStorage.setItem(NOTIFY_PREF_KEY, "off");
    applyNotifyToggleStyle();
    return;
  }
  if (Notification.permission === "default") {
    const result = await Notification.requestPermission();
    if (result !== "granted") {
      applyNotifyToggleStyle();
      return;
    }
  }
  localStorage.setItem(NOTIFY_PREF_KEY, next);
  applyNotifyToggleStyle();
  // Confirm-fire so the user can see what notifications will look like
  // and which mode they're now in.
  try {
    const n = new Notification(
      next === "all" ? "pirouette: all notifications" : "pirouette: agent requests only",
      {
        body:
          next === "all"
            ? "You'll be notified when an agent asks (pru notify) and when one finishes its turn."
            : "You'll be notified only when an agent explicitly asks (pru notify). Click notify again to add turn-end pings.",
        tag: "pirouette-test",
      },
    );
    setTimeout(() => n.close(), 3000);
  } catch {
    /* some platforms throw if not in a secure context, etc. */
  }
}

$notifyBtn.addEventListener("click", toggleNotifications);
applyNotifyToggleStyle();

/** Decide whether to suppress a notification. We don't notify if the
 *  user is actively viewing the dashboard — they can already see what
 *  happened. "Actively viewing" means tab is visible AND window has
 *  focus (a backgrounded-but-focused tab still counts as "watching"
 *  because the user could be looking at the OS notifications instead). */
function shouldFireNotification() {
  if (!notificationsEnabled()) return false;
  if (document.visibilityState === "visible" && document.hasFocus()) return false;
  return true;
}

// --- extension UI requests (AskUserQuestion bridge) ---
//
// Server pushes `extension_ui_request` envelopes when a pi extension
// (today: pi-cas-provider's AskUserQuestion handler) calls
// ctx.ui.select / .confirm / .input. We maintain a FIFO queue per
// agent, render the head of the queue for the currently-focused agent
// in a modal, and post back `extension_ui_response` (submit) or
// `extension_ui_cancel` (esc/close) over the same WS.
//
// Replay-on-reconnect: server re-broadcasts every still-open request
// when a WS connection joins, so a refresh recovers the modal.
// Multi-client / first-response-wins: server broadcasts
// `extension_ui_cancel { requestId }` once any tab answers, so the
// modal closes elsewhere via dropExtensionUIRequest().
const extUiQueueByAgent = Object.create(null);
let extUiActive = null; // { agentId, request } currently rendered, or null

function enqueueExtensionUIRequest(agentId, request) {
  const queue = (extUiQueueByAgent[agentId] ||= []);
  // De-dupe: replay-on-reconnect can deliver the same requestId twice
  // (once on initial connect, once if the server emits another broadcast
  // mid-session). Drop the dup.
  if (queue.some((r) => r.requestId === request.requestId)) return;
  if (extUiActive && extUiActive.request.requestId === request.requestId) return;
  queue.push(request);
  // Reflect "needs your attention" in the agent list. Cheap to call
  // here since renderAgentList re-reads state.
  renderAgentList();
  maybeShowNextExtensionUIRequest();
}

function dropExtensionUIRequest(agentId, requestId) {
  const queue = extUiQueueByAgent[agentId];
  if (queue) {
    extUiQueueByAgent[agentId] = queue.filter((r) => r.requestId !== requestId);
    if (extUiQueueByAgent[agentId].length === 0) delete extUiQueueByAgent[agentId];
  }
  if (extUiActive && extUiActive.request.requestId === requestId) {
    closeExtensionUIModal();
    maybeShowNextExtensionUIRequest();
  }
  renderAgentList();
}

function agentHasPendingExtensionUI(agentId) {
  if (extUiActive && extUiActive.agentId === agentId) return true;
  const queue = extUiQueueByAgent[agentId];
  return !!(queue && queue.length > 0);
}

function maybeShowNextExtensionUIRequest() {
  if (extUiActive) return;
  // Prefer the focused agent's queue; if it has nothing, take the head
  // of any agent's queue (avoids stranding requests forever when the
  // user is focused on a different agent).
  let pickAgent = null;
  let request = null;
  if (selectedAgentId && extUiQueueByAgent[selectedAgentId]?.length) {
    pickAgent = selectedAgentId;
    request = extUiQueueByAgent[selectedAgentId][0];
  } else {
    for (const [agentId, queue] of Object.entries(extUiQueueByAgent)) {
      if (queue.length > 0) {
        pickAgent = agentId;
        request = queue[0];
        break;
      }
    }
  }
  if (!pickAgent || !request) return;
  // Pop the head — it's now "active". Cancel/submit handlers move on
  // to the next via the same maybeShowNext call.
  extUiQueueByAgent[pickAgent].shift();
  if (extUiQueueByAgent[pickAgent].length === 0) delete extUiQueueByAgent[pickAgent];
  // Pull focus to the asking agent so the user has context for the
  // question. selectAgent is async (fetches history); we fire and
  // forget — the modal renders independently.
  if (pickAgent !== selectedAgentId) void selectAgent(pickAgent);
  extUiActive = { agentId: pickAgent, request };
  renderExtensionUIModal();
}

function renderExtensionUIModal() {
  if (!extUiActive) return;
  const { agentId, request } = extUiActive;
  const agent = agents.find((a) => a.id === agentId);
  $extUiTitle.textContent = request.title || "question";
  $extUiAgentLabel.textContent = agent ? `agent: ${agent.name}` : `agent: ${agentId}`;
  $extUiBody.innerHTML = "";
  $extUiMessage.classList.add("hidden");

  let getValue;
  if (request.method === "select") {
    const multi = !!request.multi;
    const inputType = multi ? "checkbox" : "radio";
    const groupName = `ext-ui-opt-${request.requestId}`;
    (request.options ?? []).forEach((opt, i) => {
      const id = `${groupName}-${i}`;
      const wrap = document.createElement("label");
      wrap.className =
        "flex items-start gap-2 px-2 py-2 rounded-lg hover:bg-base16-100 cursor-pointer";
      wrap.htmlFor = id;
      const input = document.createElement("input");
      input.type = inputType;
      input.name = groupName;
      input.value = opt.label;
      input.id = id;
      input.className = "mt-1";
      if (!multi && i === 0) input.checked = true;
      const text = document.createElement("div");
      text.className = "text-sm text-base16-700 flex-1 min-w-0";
      const label = document.createElement("div");
      label.textContent = opt.label;
      text.appendChild(label);
      if (opt.description) {
        const desc = document.createElement("div");
        desc.className = "text-[10px] text-base16-500 mt-0.5";
        desc.textContent = opt.description;
        text.appendChild(desc);
      }
      wrap.appendChild(input);
      wrap.appendChild(text);
      $extUiBody.appendChild(wrap);
    });
    getValue = () => {
      const inputs = $extUiBody.querySelectorAll(`input[name="${groupName}"]:checked`);
      if (multi) return [...inputs].map((el) => el.value);
      return inputs[0]?.value ?? null;
    };
  } else if (request.method === "confirm") {
    if (request.message) {
      $extUiMessage.textContent = request.message;
      $extUiMessage.classList.remove("hidden");
    }
    const groupName = `ext-ui-confirm-${request.requestId}`;
    for (const [label, val, defaultChecked] of [
      ["yes", true, true],
      ["no", false, false],
    ]) {
      const id = `${groupName}-${label}`;
      const wrap = document.createElement("label");
      wrap.className =
        "flex items-center gap-2 px-2 py-2 rounded-lg hover:bg-base16-100 cursor-pointer";
      wrap.htmlFor = id;
      const input = document.createElement("input");
      input.type = "radio";
      input.name = groupName;
      input.id = id;
      input.dataset.value = String(val);
      if (defaultChecked) input.checked = true;
      const text = document.createElement("span");
      text.className = "text-sm text-base16-700";
      text.textContent = label;
      wrap.appendChild(input);
      wrap.appendChild(text);
      $extUiBody.appendChild(wrap);
    }
    getValue = () => {
      const checked = $extUiBody.querySelector(`input[name="${groupName}"]:checked`);
      return checked ? checked.dataset.value === "true" : false;
    };
  } else if (request.method === "input") {
    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = request.placeholder ?? "";
    input.className =
      "w-full bg-base16-100 text-base16-700 border border-base16-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-base16-blue";
    $extUiBody.appendChild(input);
    getValue = () => input.value;
    // Focus the field once the modal is on screen.
    queueMicrotask(() => input.focus());
  } else {
    // Unknown method — close & cancel rather than risk a permanently
    // stuck modal.
    console.warn(`[ws] unknown extension UI method: ${request.method}`);
    sendExtensionUIDecision(false, null);
    return;
  }
  $extUiModal.classList.remove("hidden");
  if (request.method === "select" || request.method === "confirm") {
    // For pickers, focus the modal container so Enter / Esc keys work
    // even before the user clicks an option.
    queueMicrotask(() => $extUiSubmit.focus());
  }

  // Wire single-shot handlers; replace on every render so stale state
  // from a previous request can't fire.
  $extUiSubmit.onclick = () => sendExtensionUIDecision(true, getValue());
  $extUiCancel.onclick = () => sendExtensionUIDecision(false, null);
}

function sendExtensionUIDecision(submit, value) {
  if (!extUiActive) return;
  const { agentId, request } = extUiActive;
  if (submit) {
    // Reject obvious "no choice" cases (e.g. select with nothing
    // checked) by routing them through cancel — keeps the server's
    // contract clean.
    const empty =
      value === null ||
      value === undefined ||
      (Array.isArray(value) && value.length === 0);
    if (empty && request.method === "select") {
      submit = false;
    }
  }
  const envelope = submit
    ? {
        kind: "extension_ui_response",
        agentId,
        requestId: request.requestId,
        value,
      }
    : { kind: "extension_ui_cancel", agentId, requestId: request.requestId };
  try {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(envelope));
    } else {
      console.warn("[ws] cannot send extension UI decision: socket closed");
    }
  } catch (err) {
    console.error("[ws] failed to send extension UI decision", err);
  }
  closeExtensionUIModal();
  // The server will broadcast its own extension_ui_cancel in response,
  // which is a no-op when the modal's already closed. Move on to the
  // next queued request, if any.
  maybeShowNextExtensionUIRequest();
}

function closeExtensionUIModal() {
  extUiActive = null;
  $extUiModal.classList.add("hidden");
  $extUiSubmit.onclick = null;
  $extUiCancel.onclick = null;
  $extUiBody.innerHTML = "";
  $extUiMessage.classList.add("hidden");
}

// Esc / Enter inside the modal. Capture-phase so it beats the editor's
// own keydown wiring.
document.addEventListener(
  "keydown",
  (e) => {
    if ($extUiModal.classList.contains("hidden")) return;
    if (e.key === "Escape") {
      e.preventDefault();
      sendExtensionUIDecision(false, null);
    } else if (e.key === "Enter" && !e.shiftKey) {
      // Enter submits unless the focus is inside a text input that
      // wants a real newline — but our input flavor uses a single-line
      // <input>, where Enter naturally submits the form. Safe to
      // intercept.
      e.preventDefault();
      $extUiSubmit.click();
    }
  },
  true,
);

/** Fire a notification an agent (or a script it runs) asked for with
 *  `pru notify`. Unlike turn-end notifications these aren't suppressed
 *  while the dashboard is focused — something explicitly asked for the
 *  user's attention — and they stay up until dismissed
 *  (`requireInteraction`), since they're usually "go do X" prompts
 *  (approve a login, unblock a run) that are easy to miss. Clicking opens
 *  `url` when one was sent, otherwise focuses the dashboard on the agent. */
let agentNotifySeq = 0;
function fireAgentNotification(envelope) {
  if (!agentNotificationsEnabled()) return;
  try {
    const n = new Notification(envelope.title, {
      body: envelope.body,
      // A tag per notification, not per agent: a shared tag makes the
      // browser replace an unread notification (e.g. a login code) with
      // the agent's next one.
      tag: `pirouette-notify-${envelope.agentId}-${Date.now()}-${++agentNotifySeq}`,
      requireInteraction: true,
    });
    n.onclick = () => {
      if (envelope.url) {
        window.open(envelope.url, "_blank", "noopener,noreferrer");
      } else {
        window.focus();
        selectAgent(envelope.agentId);
      }
      n.close();
    };
  } catch {
    /* ignore — notifications can fail in non-secure contexts, etc. */
  }
}

function maybeNotifyStateChange(agent, prevState, newState) {
  // Only the meaningful transitions. Filter out boot/startup runs of
  // "running" -> "waiting_input" that happen before we have a prevState
  // (e.g. on first-load WS replay).
  if (!prevState) return;
  if (prevState === newState) return;

  let title = null;
  let body = null;
  if (newState === "waiting_input") {
    title = `${agent.name} — your turn`;
    body = "Agent finished its turn and is waiting for input.";
  } else if (newState === "error") {
    title = `${agent.name} — error`;
    body = agent.errorMessage || "Agent hit an error. Open the dashboard to see details.";
  }
  if (!title) return;
  if (!shouldFireNotification()) return;

  try {
    const n = new Notification(title, {
      body,
      tag: `pirouette-agent-${agent.id}`, // collapses repeated notifs for the same agent
    });
    n.onclick = () => {
      window.focus();
      selectAgent(agent.id);
      n.close();
    };
  } catch {
    /* ignore — notifications can fail in non-secure contexts, etc. */
  }
}
if (localStorage.getItem("pirouette-vim-mode") === "1" && !isMobileViewport()) {
  setVimEnabled(true);
} else {
  applyVimToggleStyle();
}

// --- mobile sidebar drawer ---
//
// v0.13.0 dropped the desktop left sidebar in favor of a footer below the
// input bar. v0.13.10 brings back *mobile* drawers: below the `md`
// breakpoint, #agent-footer slides in from the left (hamburger button
// at the bottom-left of the screen) and #header-actions slides in from
// the right (kebab button in the header). Above `md` everything stays
// inline and the toggle buttons + backdrop are hidden via CSS.
//
// `closeSidebar()` / `openSidebar()` are called from a handful of
// places (selectAgent, resize handler) and now close/open the LEFT
// drawer. The right drawer has its own toggle path. The shared
// #mobile-backdrop dims the page and closes whichever drawer is open
// on tap.
const $mobileMenuBtn = document.getElementById("mobile-menu-btn");
const $mobileActionsBtn = document.getElementById("mobile-actions-btn");
const $mobileBackdrop = document.getElementById("mobile-backdrop");
const $headerActions = document.getElementById("header-actions");
const $agentFooter = document.getElementById("agent-footer");
// The left chat sidebar is the element that slides in as a drawer on
// mobile. On desktop it's a persistent column (CSS handles that).
const $chatSidebar = document.getElementById("chat-sidebar");
// Aliases kept for legacy call-sites:
const $sidebar = $chatSidebar;
const $sidebarBackdrop = $mobileBackdrop;
const $sidebarToggle = $mobileMenuBtn;
function _setBackdrop() {
  if (!$mobileBackdrop) return;
  const anyOpen =
    ($chatSidebar && $chatSidebar.classList.contains("drawer-open")) ||
    ($headerActions && $headerActions.classList.contains("drawer-open"));
  $mobileBackdrop.classList.toggle("hidden", !anyOpen);
}
function openSidebar() {
  if ($chatSidebar) $chatSidebar.classList.add("drawer-open");
  // Mutual exclusion: opening the left drawer closes the right one.
  if ($headerActions) $headerActions.classList.remove("drawer-open");
  _setBackdrop();
}
function closeSidebar() {
  if ($chatSidebar) $chatSidebar.classList.remove("drawer-open");
  _setBackdrop();
}
function openActionsDrawer() {
  if ($headerActions) $headerActions.classList.add("drawer-open");
  if ($chatSidebar) $chatSidebar.classList.remove("drawer-open");
  _setBackdrop();
}
function closeActionsDrawer() {
  if ($headerActions) $headerActions.classList.remove("drawer-open");
  _setBackdrop();
}
function closeAllDrawers() {
  closeSidebar();
  closeActionsDrawer();
  closeAllPickers();
}
// v0.13.13: pickers (model / thinking / theme) become bottom-sheet
// modals on mobile. Dismissing the backdrop or pressing Esc should
// close any open picker too. Implementations close-safely if the
// picker functions aren't hoisted yet (they're declared further
// down in the file).
function closeAllPickers() {
  if ($modelPicker && !$modelPicker.classList.contains("hidden")) {
    $modelPicker.classList.add("hidden");
  }
  if ($thinkingPicker && !$thinkingPicker.classList.contains("hidden")) {
    $thinkingPicker.classList.add("hidden");
  }
  if ($themePicker && !$themePicker.classList.contains("hidden")) {
    $themePicker.classList.add("hidden");
  }
  if ($viewPicker && !$viewPicker.classList.contains("hidden")) {
    $viewPicker.classList.add("hidden");
  }
}
if ($mobileMenuBtn) {
  $mobileMenuBtn.addEventListener("click", () => {
    if ($chatSidebar && $chatSidebar.classList.contains("drawer-open")) {
      closeSidebar();
    } else {
      openSidebar();
    }
  });
}
if ($mobileActionsBtn) {
  $mobileActionsBtn.addEventListener("click", () => {
    if ($headerActions && $headerActions.classList.contains("drawer-open")) {
      closeActionsDrawer();
    } else {
      openActionsDrawer();
    }
  });
}
if ($mobileBackdrop) {
  $mobileBackdrop.addEventListener("click", closeAllDrawers);
}
// Esc closes any open drawer.
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeAllDrawers();
});

// --- resizable chat sidebar (desktop) ---
//
// The sidebar is the only place a chat's full name is visible, and the
// names got longer once chats could be renamed after the fact, so the
// column has to be the user's call rather than a constant. Width is a
// CSS custom property on <html> (see the `#chat-sidebar` rule in
// index.html for why it isn't an inline style on the element) and is
// remembered in localStorage; index.html applies the saved value before
// first paint so the column doesn't snap after load.
//
// Only meaningful on desktop: below `md` the sidebar is a drawer whose
// width is set by the mobile media query, and the handle is hidden.
const SIDEBAR_WIDTH_KEY = "pirouette-sidebar-width";
const SIDEBAR_KEY_STEP = 16;
const $sidebarResizer = document.getElementById("sidebar-resizer");

/** The stored preference, or the default if nothing (or nonsense) is
 *  stored. Not clamped -- callers do that against the live viewport, so a
 *  width dragged out on a big monitor comes back in full when you return
 *  to it rather than being permanently shrunk by a small window. */
function storedSidebarWidth() {
  const saved = Number.parseInt(localStorage.getItem(SIDEBAR_WIDTH_KEY) ?? "", 10);
  return Number.isFinite(saved) ? saved : SIDEBAR_DEFAULT_WIDTH;
}

/** Apply a width to the sidebar, clamped to the viewport. `persist: false`
 *  is for the transient applications -- every pointermove of a drag, and
 *  re-fitting after a window resize -- which must not overwrite the
 *  preference. Returns the width actually applied. */
function applySidebarWidth(width, { persist = true } = {}) {
  const px = clampSidebarWidth(width, window.innerWidth);
  document.documentElement.style.setProperty("--sidebar-width", `${px}px`);
  if (persist) localStorage.setItem(SIDEBAR_WIDTH_KEY, String(px));
  return px;
}

applySidebarWidth(storedSidebarWidth(), { persist: false });

if ($sidebarResizer && $chatSidebar) {
  let dragFromX = 0;
  let dragFromWidth = 0;
  let dragging = false;

  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    if (e && $sidebarResizer.hasPointerCapture?.(e.pointerId)) {
      $sidebarResizer.releasePointerCapture(e.pointerId);
    }
    $sidebarResizer.classList.remove("dragging");
    document.body.classList.remove("sidebar-resizing");
    // Persist what's on screen, not what the pointer asked for: the two
    // differ whenever the drag ran into a clamp.
    applySidebarWidth($chatSidebar.getBoundingClientRect().width);
  };

  $sidebarResizer.addEventListener("pointerdown", (e) => {
    if (isMobileViewport() || e.button !== 0) return;
    dragging = true;
    dragFromX = e.clientX;
    dragFromWidth = $chatSidebar.getBoundingClientRect().width;
    $sidebarResizer.setPointerCapture(e.pointerId);
    $sidebarResizer.classList.add("dragging");
    document.body.classList.add("sidebar-resizing");
    // Otherwise the drag starts a text selection in the chat behind it.
    e.preventDefault();
  });
  $sidebarResizer.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    applySidebarWidth(dragFromWidth + (e.clientX - dragFromX), { persist: false });
  });
  $sidebarResizer.addEventListener("pointerup", endDrag);
  $sidebarResizer.addEventListener("pointercancel", endDrag);
  $sidebarResizer.addEventListener("lostpointercapture", endDrag);
  // Double-click the handle to go back to the stock width.
  $sidebarResizer.addEventListener("dblclick", () => {
    applySidebarWidth(SIDEBAR_DEFAULT_WIDTH);
  });
  // Keyboard: the handle is focusable, so arrows have to work too.
  $sidebarResizer.addEventListener("keydown", (e) => {
    const current = $chatSidebar.getBoundingClientRect().width;
    if (e.key === "ArrowLeft") applySidebarWidth(current - SIDEBAR_KEY_STEP);
    else if (e.key === "ArrowRight") applySidebarWidth(current + SIDEBAR_KEY_STEP);
    else if (e.key === "Home") applySidebarWidth(SIDEBAR_DEFAULT_WIDTH);
    else return;
    e.preventDefault();
  });
}

// --- Esc (or Cmd/Ctrl+.) = interrupt the current turn -----------------------
//
// Mirrors pi's TUI, where Escape aborts the in-flight turn (and puts any
// queued steering text back in the editor). Escape is heavily overloaded in
// this app, so this handler runs in the CAPTURE phase -- before the
// textarea-level handlers -- and defers to everything with a better claim on
// the key. `escapeAction` (src/web/keys.js) owns that precedence list.
//
// We don't stopPropagation: closing state that happens to also listen for
// Escape is harmless once the interrupt fired.
//
// Note we do NOT bail on `e.defaultPrevented`. Nothing of ours can have set
// it this early -- our own Escape consumers are either checked above or run
// later in the chain -- so a flag here means something outside the page
// (a browser extension) claimed the key. That's not a reason to leave a
// runaway agent running.
//
// `Cmd+.` / `Ctrl+.` does the same thing, for the browsers where Escape
// never arrives at all. Extensions that implement modal editing (Vimium and
// friends) bind Escape to "leave insert mode", which blurs the focused
// field and swallows the key at window-capture -- earlier than any listener
// a page can register, so there is nothing to out-argue. The signature in
// the wild is an Escape that appears to do nothing except take the caret
// out of the composer, and then a *second* Escape that works, because by
// then focus is on <body> and the extension isn't in insert mode any more.
// Those extensions pass modified keys straight through, so a chord gets a
// reliable interrupt back. `Cmd+.` is also the Mac's traditional "cancel".
const ESC_LOG_LIMIT = 20;
/** Rolling record of every interrupt keypress the page actually sees, with
 *  what we did about it. "Esc does nothing" is ambiguous between "the
 *  dashboard declined" and "the dashboard was never asked" -- see the
 *  window-capture note above. `window.__pirouetteEsc` in the console
 *  distinguishes the two: entries with a `reason` mean we saw the press,
 *  an empty array means we never did. */
const escLog = [];
window.__pirouetteEsc = escLog;
/** True for the `Cmd+.` / `Ctrl+.` interrupt chord. */
function isInterruptChord(e) {
  return (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === ".";
}
document.addEventListener(
  "keydown",
  (e) => {
    const isEscape = e.key === "Escape";
    const isChord = !isEscape && isInterruptChord(e);
    if (!isEscape && !isChord) return;
    const { action, reason } = escapeAction({
      extUiModalOpen: !$extUiModal.classList.contains("hidden"),
      // Either centred modal: both close on Escape themselves.
      projectModalOpen:
        (Boolean($projModal) && !$projModal.classList.contains("hidden")) ||
        document.getElementById("host-commands-modal")?.classList.contains("hidden") === false,
      mentionPopupOpen: !$mentionPopup.classList.contains("hidden"),
      slashPopupOpen: !$slashPopup.classList.contains("hidden"),
      drawerOpen:
        ($chatSidebar && $chatSidebar.classList.contains("drawer-open")) ||
        ($headerActions && $headerActions.classList.contains("drawer-open")),
      pickerOpen:
        ($modelPicker && !$modelPicker.classList.contains("hidden")) ||
        ($thinkingPicker && !$thinkingPicker.classList.contains("hidden")) ||
        ($themePicker && !$themePicker.classList.contains("hidden")) ||
        ($viewPicker && !$viewPicker.classList.contains("hidden")),
      // The chord isn't a vim key, so vim has no claim on it.
      vimInsertMode:
        isEscape &&
        vim.isEnabled() &&
        document.activeElement === $input &&
        vim.mode === "insert",
      canInterrupt: canInterruptSelected(),
    });
    escLog.push({
      at: new Date().toISOString(),
      key: isEscape ? "Escape" : "Cmd/Ctrl+.",
      action,
      reason,
      focus: document.activeElement?.id || document.activeElement?.tagName || null,
      // True means a listener that ran before ours -- i.e. not ours -- had
      // already claimed the key.
      defaultPrevented: e.defaultPrevented,
      agentState: agents.find((a) => a.id === selectedAgentId)?.state ?? null,
    });
    if (escLog.length > ESC_LOG_LIMIT) escLog.shift();
    console.debug("[esc]", action, reason, escLog[escLog.length - 1]);
    if (reason === "nothing-in-flight") passageCursor.clear();
    if (action !== "interrupt") return;
    // The chord has no useful default (and on some browsers a stale one:
    // Cmd+. was "stop loading" on the Mac), so claim it outright.
    if (isChord) e.preventDefault();
    void interruptAgent();
  },
  true,
);

// --- input log ---
//
// "My dictation tool didn't put its text in the box" can't be diagnosed
// after the fact without knowing what the page was sent. So we keep a
// rolling record of pastes, shortcut chords, edits and focus changes around
// the message box (never the text itself: see input-log.js), and `/inputlog`
// writes it into the box to send to an agent. Also on `__pirouetteInput`.
const inputLog = createInputLog();
window.__pirouetteInput = inputLog.entries;
/** What the page looked like when an event arrived. Only the unusual is
 *  reported, so a normal entry stays one short line. */
function inputLogContext(target) {
  const active = document.activeElement;
  return {
    // Focus somewhere other than where the event went.
    ...(active !== target && { focus: active?.id ? `#${active.id}` : (active?.tagName.toLowerCase() ?? null) }),
    ...(!document.hasFocus() && { windowUnfocused: true }),
    ...(vim.isEnabled() && vim.mode !== "insert" && { vim: vim.mode }),
    ...($input.readOnly && { readOnly: true }),
    agent: agents.find((a) => a.id === selectedAgentId)?.state ?? null,
  };
}
for (const type of INPUT_LOG_EVENTS) {
  window.addEventListener(
    type,
    (e) => {
      const onInput = e.target === $input;
      // Edits and focus changes matter for the message box (and focus for
      // the window as a whole); chords and pastes matter wherever they
      // land, since landing somewhere else is itself the finding.
      if (type === "focus" || type === "blur") {
        if (!onInput && e.target !== window) return;
      } else if (type !== "keydown" && type !== "paste" && !onInput) {
        return;
      }
      const entry = describeInputEvent(e);
      if (!entry) return;
      const stored = inputLog.record(entry, entry.typing ? {} : inputLogContext(e.target));
      // Whether anyone cancelled it is only known once dispatch is over.
      if (!entry.typing) setTimeout(() => e.defaultPrevented && (stored.prevented = true));
    },
    true,
  );
}
document.addEventListener("visibilitychange", () => {
  inputLog.record({ type: "visibility", state: document.visibilityState });
});
// A page too busy to handle a paste promptly reads the clipboard late, by
// which time a tool that restores the old clipboard may have done so.
try {
  new PerformanceObserver((list) => {
    for (const task of list.getEntries()) {
      if (task.duration >= 200) inputLog.record({ type: "stall", ms: Math.round(task.duration) });
    }
  }).observe({ type: "longtask" });
} catch {
  // No longtask support (Safari, Firefox): the log just lacks stalls.
}

/** `/inputlog`: put the log in the message box, to send with a note on
 *  what went wrong. Not the clipboard, which is often what's under test. */
function insertInputLog() {
  const report = formatInputLog(inputLog.entries, {
    vim: vim.isEnabled() ? vim.mode : "off",
    browser: navigator.userAgent,
  });
  const existing = $input.value.trim();
  $input.value = `${[existing, report].filter(Boolean).join("\n\n")}\n\n`;
  autoResize();
  $input.focus();
  vim.enterInsertMode();
  $input.setSelectionRange($input.value.length, $input.value.length);
}

// Each quote lands after whatever is already typed, so one message can
// answer several passages, from any of the agent's messages.
function quoteIntoInput(text) {
  $input.value = appendQuote($input.value, text);
  autoResize();
  $input.focus();
  vim.enterInsertMode();
  $input.setSelectionRange($input.value.length, $input.value.length);
  $input.scrollTop = $input.scrollHeight;
}
const quoteReply = installQuoteReply($messages, quoteIntoInput, { storage: localStorage });
// Items in the side panel are answered the same way.
installQuoteReply(document.getElementById("needs-body"), quoteIntoInput, {
  rowSelector: "#needs-body",
  id: "needs-quote-btn",
  timing: quoteReply.timing,
});
installQuoteReply(document.getElementById("summary-body"), quoteIntoInput, {
  rowSelector: "#summary-body",
  id: "summary-quote-btn",
  timing: quoteReply.timing,
  onRemove: removeSummaryItem,
});

// The summary's ✕: delete that item from the agent's summary file. The
// server's agent_summary broadcast then redraws the panel without it.
async function removeSummaryItem(text, el) {
  const agentId = sidePanel.selectedId;
  if (!agentId) return;
  el.classList.add("doc-removing");
  try {
    const res = await fetch(`/api/agents/${agentId}/summary/remove`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) {
      el.classList.remove("doc-removing");
      const data = await res.json().catch(() => ({}));
      alert(`Couldn't remove that from the summary: ${data.error || res.statusText}`);
    }
  } catch (err) {
    el.classList.remove("doc-removing");
    alert(`Couldn't remove that from the summary: ${err}`);
  }
}

// --- keyboard shortcuts (shortcuts.js) ---

const passageCursor = createPassageCursor($messages);

/** Something is open that owns the keyboard until it closes. */
function overlayOpen() {
  const shown = (el) => Boolean(el) && !el.classList.contains("hidden");
  return (
    [$extUiModal, $projModal, document.getElementById("host-commands-modal")].some(shown) ||
    [$mentionPopup, $slashPopup, $modelPicker, $thinkingPicker, $themePicker, $viewPicker].some(shown)
  );
}

/** Open the chat above or below the open one, in sidebar order. */
function stepChat(delta) {
  const ids = [...$agentList.querySelectorAll("[data-agent-id]")].map((b) => b.dataset.agentId);
  const id = adjacent(ids, selectedAgentId, delta);
  if (id) openChatFromKeyboard(id);
}

/** Move to the project above or below the selected one: to its first chat,
 *  or just select it when it has none showing. */
function stepProject(delta) {
  const names = [...$agentList.querySelectorAll("[data-project-select]")].map((b) => b.dataset.projectSelect);
  const name = adjacent(names, selectedProjectName, delta);
  if (!name) return;
  const first = [...$agentList.querySelectorAll("[data-agent-id]")]
    .map((b) => b.dataset.agentId)
    .find((id) => agents.find((a) => a.id === id)?.projectName === name);
  if (first) openChatFromKeyboard(first);
  else selectProject(name);
  [...$agentList.querySelectorAll("[data-project-select]")]
    .find((b) => b.dataset.projectSelect === name)
    ?.scrollIntoView?.({ block: "nearest" });
}

/** Archive the open chat, with the chats nested under it, and move on to the
 *  one below them (above, at the end of the list), or bring it back if it is already archived. */
function toggleArchiveFromKeyboard() {
  const agent = agents.find((a) => a.id === selectedAgentId);
  if (!agent) return;
  if (agent.archived) return void setAgentArchived(agent.id, false);
  const nested = new Set(nestedAgents(agents, agent.id).map((a) => a.id));
  const ids = [...$agentList.querySelectorAll("[data-agent-id]")]
    .map((b) => b.dataset.agentId)
    .filter((id) => !nested.has(id));
  const next = adjacent(ids, agent.id, 1) ?? adjacent(ids, agent.id, -1);
  void setAgentArchived(agent.id, true);
  if (next) openChatFromKeyboard(next);
}

function openChatFromKeyboard(id) {
  void selectAgent(id);
  [...$agentList.querySelectorAll("[data-agent-id]")]
    .find((b) => b.dataset.agentId === id)
    ?.scrollIntoView?.({ block: "nearest" });
}

function runShortcut(action) {
  switch (action) {
    case "passage-prev":
    case "passage-next":
    case "message-prev":
    case "message-next": {
      // Moving the highlight scrolls the transcript like the user would.
      stopFollowingBottom();
      const delta = action.endsWith("prev") ? -1 : 1;
      if (action.startsWith("passage")) passageCursor.move(delta);
      else passageCursor.moveMessage(delta);
      break;
    }
    case "quote": {
      const text = passageCursor.text();
      if (text) quoteIntoInput(text);
      break;
    }
    case "chat-prev": stepChat(-1); break;
    case "chat-next": stepChat(1); break;
    case "project-prev": stepProject(-1); break;
    case "project-next": stepProject(1); break;
    case "archive": toggleArchiveFromKeyboard(); break;
    case "focus-input": $input.focus(); break;
    case "help": alert(SHORTCUT_HELP); break;
  }
}

document.addEventListener(
  "keydown",
  (e) => {
    const t = /** @type {HTMLElement | null} */ (e.target);
    const action = shortcutAction(e, {
      typing: Boolean(t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))),
      onControl: Boolean(t?.closest?.("button, a, summary, [role=button], [tabindex]")),
    });
    if (!action || overlayOpen()) return;
    // Claimed outright: Option+key would otherwise type a symbol, and vim
    // mode would see the key too.
    e.preventDefault();
    e.stopPropagation();
    runShortcut(action);
  },
  true,
);

window.addEventListener("resize", () => {
  updateInputPlaceholder();
  // Re-fit the saved width to the new viewport (never persisting: a
  // temporarily narrow window shouldn't cost the user their preference).
  applySidebarWidth(storedSidebarWidth(), { persist: false });
  // Drawers are a mobile affordance, and `drawer-open` is a class that
  // outlives the viewport that justified it: open the sidebar on a narrow
  // window, widen it, and the class stays set on an element the desktop
  // layout renders inline. Nothing looks wrong, but every Escape from then
  // on is spent "closing" an invisible drawer instead of interrupting.
  if (!isMobileViewport()) closeAllDrawers();
});

// --- pi-md ResizeObserver ---
//
// Pi-tui's markdown renderer pre-wraps lines at a column width that
// we measure from the bubble width. When that width changes (window
// resize, sidebar opening/closing, orientation flip), the box-drawing
// tables and wrapped paragraphs need to be re-rendered against the
// new width or they'll either look truncated or have ragged trailing
// space.
//
// We observe `#messages` (the container that owns the bubble width)
// and trigger a full `renderMessages()` only when the COLUMN COUNT
// actually changes -- most resize events on the window don't change
// the column count by a meaningful amount (pixel-level jitter from
// scrollbar appearing/disappearing, etc).
const _piMdResizeObserver = new ResizeObserver(() => {
  // The viewport changed height under a reader who was at the bottom (the
  // message box grew a line, the queue strip appeared): keep the end of
  // the transcript in view rather than sliding it under the input bar.
  if (isFollowingBottom()) jumpToBottom();
  // Skip the very first tick (the observer fires once on attach with
  // the initial size; renderMessages will already have used that
  // width via its own measureBubbleWidthCols call).
  const cols = measureBubbleWidthCols();
  if (_lastRenderWidthCols !== null && cols === _lastRenderWidthCols) return;
  _lastRenderWidthCols = cols;
  // Flow layout rewraps itself.
  if (!monoFont) return;
  // Skip when there's nothing useful to render.
  if (!selectedAgentId) return;
  renderMessages();
});
_piMdResizeObserver.observe($messages);

// --- model picker ---
//
// Click `model ▾` in the agent header → popup with all available models
// (sorted by provider). Click an entry to switch this agent. The change
// persists on the agent config (so resumes pick it up) and reconfigures
// the live session via pi's `setModel()` if it's running.

/** @type {{ qualifiedId: string, provider: string, id: string, contextWindow: number, reasoning: boolean }[]} */
let modelList = [];
let modelPickerCurrent = "";

async function fetchModels() {
  if (!selectedAgentId || isPendingChat(selectedAgentId)) return;
  try {
    const res = await fetch(`/api/agents/${selectedAgentId}/models`);
    if (!res.ok) return;
    const data = await res.json();
    modelList = Array.isArray(data.models) ? data.models : [];
    modelPickerCurrent = data.current || "";
  } catch (err) {
    console.error("failed to fetch models:", err);
  }
}

function renderModelList(filter = "") {
  const f = filter.toLowerCase();
  const matches = modelList.filter((m) => m.qualifiedId.toLowerCase().includes(f));
  if (matches.length === 0) {
    $modelList.innerHTML =
      '<div class="px-3 py-2 text-xs italic text-base16-500">no matches</div>';
    return;
  }
  // Group by provider so the dropdown is easier to scan.
  /** @type {Record<string, typeof matches>} */
  const grouped = {};
  for (const m of matches) {
    if (!grouped[m.provider]) grouped[m.provider] = [];
    grouped[m.provider].push(m);
  }
  let html = "";
  for (const provider of Object.keys(grouped).sort()) {
    html += `<div class="px-3 pt-2 pb-1 text-[10px] uppercase tracking-wide font-bold text-base16-500">${escHtml(provider)}</div>`;
    for (const m of grouped[provider]) {
      const isCurrent = m.qualifiedId === modelPickerCurrent;
      const reasoning = m.reasoning ? ' <span class="text-[9px] text-base16-purple ml-1">reasoning</span>' : "";
      const ctx = m.contextWindow > 0 ? ` <span class="text-[9px] text-base16-500">${formatTokens(m.contextWindow)}</span>` : "";
      const checkmark = isCurrent ? '<span class="text-base16-green mr-1">✓</span>' : '<span class="mr-1"> </span>';
      const activeClass = isCurrent
        ? "bg-base16-green/10 text-base16-700"
        : "hover:bg-base16-200 text-base16-600";
      html += `
        <button
          class="w-full text-left px-3 py-1.5 text-sm font-mono cursor-pointer ${activeClass}"
          data-model-id="${escHtml(m.qualifiedId)}"
        >${checkmark}${escHtml(m.id)}${ctx}${reasoning}</button>`;
    }
  }
  $modelList.innerHTML = html;
}

function openModelPicker() {
  if (!selectedAgentId || isPendingChat(selectedAgentId)) return;
  $modelPicker.classList.remove("hidden");
  $modelSearch.value = "";
  renderModelList();
  // Lazy fetch / refresh — list might be empty on first open or stale
  // after the agent's resolved model changed.
  void fetchModels().then(() => renderModelList($modelSearch.value));
  setTimeout(() => $modelSearch.focus(), 0);
}
function closeModelPicker() {
  $modelPicker.classList.add("hidden");
}

$modelBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  if ($modelPicker.classList.contains("hidden")) openModelPicker();
  else closeModelPicker();
});
$modelSearch.addEventListener("input", () => renderModelList($modelSearch.value));
$modelList.addEventListener("click", async (e) => {
  const target = e.target.closest("[data-model-id]");
  if (!target) return;
  const qualifiedId = target.getAttribute("data-model-id");
  if (!qualifiedId || !selectedAgentId) return;
  closeModelPicker();
  try {
    const res = await fetch(`/api/agents/${selectedAgentId}/model`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: qualifiedId }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      alert(`Failed to set model: ${data.error || res.statusText}`);
    }
    // The server broadcasts a state_change so the header re-renders.
  } catch (err) {
    alert(`Failed to set model: ${err}`);
  }
});
// Click outside the picker to close.
document.addEventListener("click", (e) => {
  if (
    !$modelPicker.classList.contains("hidden") &&
    !$modelPicker.contains(e.target) &&
    e.target !== $modelBtn
  ) {
    closeModelPicker();
  }
  if (
    !$thinkingPicker.classList.contains("hidden") &&
    !$thinkingPicker.contains(e.target) &&
    e.target !== $thinkingBtn
  ) {
    closeThinkingPicker();
  }
});

// --- thinking-level picker ---
//
// Mirror of the model picker but for reasoning effort. Five fixed
// options. Click `thinking ▾` -> popup -> click a level. Server
// persists on agent config + reconfigures live session via pi's
// `setThinkingLevel()`. UI re-renders via the broadcast state-change.

const THINKING_LEVELS = /** @type {const} */ (["off", "minimal", "low", "medium", "high", "xhigh"]);

function renderThinkingList() {
  // `agents` is a flat array (not a map) -- mirroring how every other
  // dashboard handler looks up the current agent. Earlier draft mistakenly
  // referenced `agentsById`, which doesn't exist.
  const agent = selectedAgentId ? agents.find((a) => a.id === selectedAgentId) : null;
  const current = (agent && agent.thinkingLevel) || "off";
  let html = "";
  for (const level of THINKING_LEVELS) {
    const isCurrent = level === current;
    const checkmark = isCurrent
      ? '<span class="text-base16-green mr-1">✓</span>'
      : '<span class="mr-1"> </span>';
    const activeClass = isCurrent
      ? "bg-base16-green/10 text-base16-700"
      : "hover:bg-base16-200 text-base16-600";
    html += `
      <button
        class="w-full text-left px-3 py-1.5 text-sm cursor-pointer ${activeClass}"
        data-thinking-level="${level}"
      >${checkmark}${level}</button>`;
  }
  $thinkingList.innerHTML = html;
}

function openThinkingPicker() {
  if (!selectedAgentId || isPendingChat(selectedAgentId)) return;
  $thinkingPicker.classList.remove("hidden");
  renderThinkingList();
}
function closeThinkingPicker() {
  $thinkingPicker.classList.add("hidden");
}

$thinkingBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  if ($thinkingPicker.classList.contains("hidden")) openThinkingPicker();
  else closeThinkingPicker();
});
$thinkingList.addEventListener("click", async (e) => {
  const target = e.target.closest("[data-thinking-level]");
  if (!target) return;
  const level = target.getAttribute("data-thinking-level");
  if (!level || !selectedAgentId) return;
  closeThinkingPicker();
  try {
    const res = await fetch(`/api/agents/${selectedAgentId}/thinking-level`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ level }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      alert(`Failed to set thinking level: ${data.error || res.statusText}`);
      return;
    }
    // Optimistically reflect the change in our cached agent state so the
    // header label updates immediately. The server's state_change broadcast
    // also triggers a re-render shortly after.
    const cached = agents.find((a) => a.id === selectedAgentId);
    if (cached) {
      cached.thinkingLevel = level;
      renderAgentHeader();
    }
  } catch (err) {
    alert(`Failed to set thinking level: ${err}`);
  }
});

// --- helpers ---

function stateFor(agentId) {
  if (!transcriptByAgent[agentId]) {
    transcriptByAgent[agentId] = initialTranscriptState();
  }
  return transcriptByAgent[agentId];
}

function maybeStartActivityTicker() {
  if (activityTimer) return;
  activityTimer = setInterval(() => {
    if (Object.keys(currentActivity).length === 0) {
      clearInterval(activityTimer);
      activityTimer = null;
      return;
    }
    renderAgentList();
    if (selectedAgentId && currentActivity[selectedAgentId]) {
      renderAgentHeader();
    }
  }, 1000);
}

async function fetchHistory(agentId) {
  try {
    const res = await fetch(`/api/agents/${agentId}/messages`);
    if (!res.ok) return;
    const data = await res.json();
    if (Array.isArray(data.messages)) {
      const prev = stateFor(agentId);
      const prevMessages = prev.messages;
      const agent = agents.find((a) => a.id === agentId);
      const idle =
        agent?.state !== "running" &&
        prev.queue.steering.length === 0 &&
        prev.queue.followUp.length === 0;
      transcriptByAgent[agentId] = {
        // History replaces messages, not live queue/compaction status. In
        // particular, don't erase a failure as soon as history is fetched.
        ...prev,
        messages: reuseUnchangedMessages(prevMessages, data.messages),
        pending: pendingAfterHistory(prev.pending, prevMessages, data.messages, idle),
        streamingText: "",
        streamingThinking: "",
      };
      historyLoaded[agentId] = true;
      if (agentId === selectedAgentId) renderMessages();
    }
  } catch (err) {
    console.error("failed to fetch history:", err);
  }
}

/** Keep the previous message object wherever the refetched one is the same,
 *  so the transcript's per-message render cache (keyed by object) still
 *  hits: history is refetched at the end of every turn, and without this
 *  each refetch re-rendered every row's markdown. */
function reuseUnchangedMessages(prev, next) {
  if (!prev || prev.length === 0) return next;
  const out = next.slice();
  const n = Math.min(prev.length, next.length);
  for (let i = 0; i < n; i++) {
    const a = prev[i];
    const b = next[i];
    if (a === b) continue;
    if (a.role !== b.role || a.ts !== b.ts || a.content !== b.content) continue;
    if (JSON.stringify(a) === JSON.stringify(b)) out[i] = a;
  }
  return out;
}

/** Fetch the pi-style footer stats (tokens, context, cost, thinking) for
 *  an agent and re-render the header if it's the currently-selected one.
 *  No-op on stopped / errored agents (server returns null stats). */
async function fetchStats(agentId) {
  try {
    const res = await fetch(`/api/agents/${agentId}/stats`);
    if (!res.ok) return;
    const data = await res.json();
    statsByAgent[agentId] = data.stats;
    if (agentId === selectedAgentId) renderAgentHeader();
  } catch (err) {
    console.error("failed to fetch stats:", err);
  }
}

function persistExpandedAgents() {
  // Forget chats that no longer exist, once we know which ones do.
  if (agents.length > 0) {
    const known = new Set(agents.map((a) => a.id));
    for (const id of expandedAgents) if (!known.has(id)) expandedAgents.delete(id);
  }
  localStorage.setItem("pirouette-expanded-agents", JSON.stringify([...expandedAgents]));
}

function toggleAgentExpanded(id) {
  if (expandedAgents.has(id)) expandedAgents.delete(id);
  else expandedAgents.add(id);
  persistExpandedAgents();
  renderAgentList();
}

/** Open the chats above `id` in its tree, so its row is showing. */
function revealAgent(id) {
  const closed = ancestorIds(agents, id).filter((a) => !expandedAgents.has(a));
  if (closed.length === 0) return;
  for (const a of closed) expandedAgents.add(a);
  persistExpandedAgents();
}

function persistCollapsed() {
  localStorage.setItem(
    "pirouette-collapsed-projects",
    JSON.stringify([...collapsedProjects]),
  );
}

/** Creation arrives via both HTTP and WS, in either order. Keep one record
 *  and don't overwrite newer state changes with the creation snapshot. */
function rememberCreatedAgent(agent) {
  if (!agents.some((a) => a.id === agent.id)) agents.push(agent);
}

// --- websocket ---

function connectWs() {
  const protocol = location.protocol === "https:" ? "wss" : "ws";
  const socket = new WebSocket(`${protocol}://${location.host}/ws`);
  ws = socket;

  socket.onopen = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (wsEverConnected) resyncOnAgentsList = true;
    wsEverConnected = true;
  };
  socket.onmessage = (evt) => handleWsMessage(JSON.parse(evt.data));
  socket.onclose = () => {
    // A socket replaced by reconnectNow() must not schedule another one.
    if (ws !== socket) return;
    reconnectTimer = setTimeout(connectWs, 2000);
  };
  socket.onerror = () => socket.close();
}

/** Reconnect straight away if the socket is down, rather than waiting on
 *  the retry timer: browsers throttle timers in background tabs and across
 *  sleep, so the 2s retry can fire long after the user is back. */
function reconnectNow() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  connectWs();
}

/** After a reconnect, local transcripts are missing whatever was broadcast
 *  while the socket was down. Mark every cached history stale so selecting
 *  a chat refetches it, drop live activity for agents that are no longer
 *  running, and refetch the open chat now. */
function resyncAfterReconnect() {
  for (const id of Object.keys(historyLoaded)) historyLoaded[id] = false;
  for (const a of agents) {
    if (a.state !== "running") {
      delete currentActivity[a.id];
      delete runningBashByAgent[a.id];
    }
  }
  renderAgentList();
  const id = selectedAgentId;
  if (!id) return;
  const agent = agents.find((a) => a.id === id);
  if (!agent) return;
  renderAgentHeader();
  void fetchHistory(id);
  void fetchStats(id);
  if (agent.state === "running") void refreshRunningBash(id);
}

function handleWsMessage(envelope) {
  switch (envelope.kind) {
    case "agents_list":
      // Keep chats still being created: the server doesn't know them yet.
      agents = [...envelope.agents, ...agents.filter((a) => a.pending)];
      renderAgentList();
      if (resyncOnAgentsList) {
        resyncOnAgentsList = false;
        resyncAfterReconnect();
      }
      if (pendingHashAgentId) {
        const id = pendingHashAgentId;
        pendingHashAgentId = null;
        if (agents.some((a) => a.id === id)) {
          if (!selectedAgentId) void selectAgent(id);
        } else if (!selectedAgentId) {
          writeAgentHash(null);
        }
      }
      break;

    case "agent_watches":
      watchCounts = envelope.counts || {};
      renderAgentList();
      break;

    case "agent_needs":
    case "agent_summary":
      sidePanel.handleEnvelope(envelope);
      break;

    case "projects_list":
      projects = envelope.projects;
      // Default selection: keep whatever was selected if it still exists,
      // otherwise fall back to scratchpad.
      if (!projects.find((p) => p.name === selectedProjectName)) {
        selectedProjectName = projects[0]?.name ?? "scratchpad";
      }
      renderAgentList();
      break;

    case "project_created":
      projects.push(envelope.project);
      selectedProjectName = envelope.project.name;
      renderAgentList();
      break;

    case "project_removed":
      projects = projects.filter((p) => p.name !== envelope.projectName);
      if (selectedProjectName === envelope.projectName) {
        selectedProjectName = projects[0]?.name ?? "scratchpad";
      }
      renderAgentList();
      break;

    case "agent_created":
      // A broadcast is not a navigation request: it may come from the CLI,
      // another agent, or another tab. Only explicit local actions select.
      rememberCreatedAgent(envelope.agent);
      renderAgentList();
      break;

    case "agent_removed":
      agents = agents.filter((a) => a.id !== envelope.agentId);
      delete transcriptByAgent[envelope.agentId];
      delete currentActivity[envelope.agentId];
      delete statsByAgent[envelope.agentId];
      expandedItemsByAgent.delete(envelope.agentId);
      extensionUI.forgetAgent(envelope.agentId);
      if (selectedAgentId === envelope.agentId) {
        selectedAgentId = null;
        writeAgentHash(null);
        sidePanel.setSelectedAgent(null);
        renderAgentHeader();
        renderMessages();
      }
      renderAgentList();
      break;

    case "agent_updated": {
      // A metadata-only update (e.g. archive/unarchive). Merge the new
      // fields into the local agent record and re-render the list.
      const idx = agents.findIndex((a) => a.id === envelope.agentId);
      if (idx !== -1 && envelope.agent) {
        agents[idx] = { ...agents[idx], ...envelope.agent };
      }
      renderAgentList();
      if (selectedAgentId === envelope.agentId) renderAgentHeader();
      break;
    }

    case "agent_rolled_back":
      // The chat was rolled back to an earlier message (here or in another
      // tab): the tail of the transcript is gone, so reload it.
      historyLoaded[envelope.agentId] = false;
      if (selectedAgentId === envelope.agentId) {
        void fetchHistory(envelope.agentId);
        void fetchStats(envelope.agentId);
      }
      break;

    case "agent_session_reset":
      // The server discarded this agent's session and started a fresh one
      // (in response to /new). Clear local transcript caches so the next
      // render shows the empty-state placeholder; tool-expansion state
      // for this agent's old keys also goes stale, so wipe it too.
      delete transcriptByAgent[envelope.agentId];
      delete currentActivity[envelope.agentId];
      historyLoaded[envelope.agentId] = true; // empty server history; skip refetch
      expandedItemsByAgent.delete(envelope.agentId);
      if (selectedAgentId === envelope.agentId) renderMessages();
      break;

    case "agent_state_change": {
      const agent = agents.find((a) => a.id === envelope.agentId);
      const prevState = agent?.state;
      // A turn that ended (or was aborted) has no tool calls in flight.
      if (envelope.state !== "running") delete runningBashByAgent[envelope.agentId];
      if (agent) {
        agent.state = envelope.state;
        renderAgentList();
        if (selectedAgentId === envelope.agentId) {
          renderAgentHeader();
          renderMessages();
        }
      }
      if (envelope.state === "idle" || envelope.state === "waiting_input") {
        historyLoaded[envelope.agentId] = false;
        if (selectedAgentId === envelope.agentId) {
          fetchHistory(envelope.agentId);
          fetchStats(envelope.agentId);
        }
        // First agent to come up: extension commands are now readable on
        // the server side. Refresh the manifest so the slash popup picks
        // up `/cas-fast`, `/cas-okta`, etc. Only when empty -- once we
        // have any commands, every running agent's runner has the same
        // set, so further state changes don't move the needle.
        if (commandsManifest.length === 0) void loadCommandsManifest();
      }
      // Browser notification: agent just transitioned from "running" (or
      // similar in-progress state) to "waiting_input" (turn complete).
      // Or to "error". The notify helper itself decides whether to fire
      // based on permission + visibility — see app.js notification block.
      if (agent) maybeNotifyStateChange(agent, prevState, envelope.state);
      break;
    }

    case "agent_event":
      handleAgentEvent(envelope.agentId, envelope.event);
      break;

    case "extension_ui_request":
      enqueueExtensionUIRequest(envelope.agentId, envelope.request);
      break;

    case "extension_ui_cancel":
      // Server told us this request is no longer active (another tab
      // answered, AbortSignal fired, or the agent was stopped). Drop it
      // from the queue and close the modal if it's the one on screen.
      dropExtensionUIRequest(envelope.agentId, envelope.requestId);
      break;

    case "agent_notify":
      // Explicit desktop notification (`pru notify`).
      fireAgentNotification(envelope);
      break;

    case "extension_ui_notify":
    case "extension_ui_status":
    case "extension_ui_widget":
      // Fire-and-forget notification / persistent status set by an
      // extension. Rendered as a toast in the deck, or a pill in the
      // agent header, by ExtensionUISurface.
      extensionUI.handleEnvelope(envelope);
      break;

    case "fast_mode":
      // Fast-mode badge state per model (a provider's `pi:fast-mode`
      // channel). Empty until a fast-mode-capable provider reports in.
      fastModeSnapshot = envelope.snapshot ?? { global: null, byModel: {} };
      renderFastModeBadge();
      break;

    case "ui_version":
      handleUiVersion(envelope.version);
      break;

    case "error":
      console.error("[server]", envelope.message);
      break;
  }
}

// --- dashboard updates ---
//
// An update that changes only the dashboard skips the server restart, so
// the socket stays up and this tab keeps running the old code. The server
// sends the dashboard's version on connect and whenever its files change;
// the first one this page sees is the version it loaded. When they differ,
// offer a reload, and take it unprompted while the tab is in the
// background and nothing typed would be lost.

/** Version of the dashboard this page loaded, from the first ui_version. */
let loadedUiVersion = null;
let uiUpdateAvailable = false;
const $uiUpdateBanner = document.getElementById("ui-update-banner");

function handleUiVersion(version) {
  if (!version) return;
  if (loadedUiVersion === null) {
    loadedUiVersion = version;
    return;
  }
  uiUpdateAvailable = version !== loadedUiVersion;
  $uiUpdateBanner.classList.toggle("hidden", !uiUpdateAvailable);
  reloadForUiUpdateIfIdle();
}

/** True if reloading would throw away something the user typed or
 *  attached: the message box, attachments, or any other text field. */
function hasUnsavedInput() {
  if (pendingImages.length > 0 || pendingFiles.length > 0) return true;
  const fields = document.querySelectorAll(
    'textarea, input:not([type]), input[type="text"], input[type="search"]',
  );
  return [...fields].some((el) => el.value.trim() !== "");
}

function reloadForUiUpdateIfIdle() {
  if (!uiUpdateAvailable || document.visibilityState !== "hidden" || hasUnsavedInput()) return;
  location.reload();
}

document.getElementById("ui-update-reload").addEventListener("click", () => location.reload());
document.addEventListener("visibilitychange", reloadForUiUpdateIfIdle);

function handleAgentEvent(agentId, event) {
  const prev = stateFor(agentId);
  transcriptByAgent[agentId] = reduceEvent(prev, event);
  if (event.type === "message_end" && event.role === "assistant" && prev.streamingThinking) {
    const expanded = expandedItemsFor(agentId);
    if (expanded.delete(STREAMING_THINKING_KEY)) {
      expanded.add(`msg:${prev.messages.length}`);
    }
  }

  if (event.type === "tool_execution_start" && event.toolName === "bash" && event.toolCallId) {
    (runningBashByAgent[agentId] ??= new Set()).add(event.toolCallId);
  } else if (event.type === "tool_execution_end" && event.toolCallId) {
    runningBashByAgent[agentId]?.delete(event.toolCallId);
  }

  if (event.type === "tool_execution_start") {
    const desc = describeToolCall(event.toolName, event.args);
    currentActivity[agentId] = {
      tool: desc.header,
      subtitle: desc.subtitle,
      since: Date.now(),
    };
    maybeStartActivityTicker();
    renderAgentList();
    if (agentId === selectedAgentId) renderAgentHeader();
  } else if (event.type === "tool_execution_end") {
    delete currentActivity[agentId];
    renderAgentList();
    if (agentId === selectedAgentId) renderAgentHeader();
  } else if (event.type === "compaction_start") {
    // Mirror compaction into the header's activity strip so the user sees
    // "▶ compacting…" next to the agent name as well as the inline block.
    const reason = typeof event.reason === "string" ? event.reason : null;
    currentActivity[agentId] = {
      tool: "compact",
      // Same wording as the transcript row: pi's "manual" is anything that
      // asked for a compaction, not necessarily the user.
      subtitle: reason ? `(${reason === "manual" ? "requested" : reason})` : "",
      since: Date.now(),
    };
    maybeStartActivityTicker();
    renderAgentList();
    if (agentId === selectedAgentId) {
      renderAgentHeader();
      renderMessages();
    }
  } else if (event.type === "compaction_end") {
    // Drop the activity entry. The transcript already shows the result
    // line via the COMPACTION_KEY block. Only a successful compaction has
    // rewritten the session history; don't refetch (and clear streaming
    // content) when compaction failed or was cancelled.
    delete currentActivity[agentId];
    renderAgentList();
    if (agentId === selectedAgentId) {
      renderAgentHeader();
      renderMessages();
      // The fetched history will arrive shortly and reconcile the
      // messages list. We leave `historyLoaded` at true so other code
      // paths don't double-fetch; fetchHistory itself overwrites the
      // cached transcript.
      if (event.result && !event.errorMessage && !event.aborted) void fetchHistory(agentId);
      void fetchStats(agentId);
    }
  }

  // Incremental path for text/thinking streaming: touch only the live bubble
  // instead of rebuilding the whole messages container. Falls back to a full
  // render if the element doesn't exist yet (first delta of a turn).
  //
  // Element IDs must match what transcript.js emits for streaming=true
  // messages: `streaming-body` (assistant) and `streaming-thinking-body` (thinking).
  if (event.type === "message_update" && event.updateType === "text_delta") {
    if (agentId === selectedAgentId) scheduleStreamingUpdate("text");
  } else if (event.type === "message_update" && event.updateType === "thinking_delta") {
    if (agentId === selectedAgentId) scheduleStreamingUpdate("thinking");
  } else if (agentId === selectedAgentId) {
    // Many events change nothing the transcript shows (tool-call argument
    // deltas, tool progress updates, turn boundaries); a tool call writing
    // a big file streams hundreds of them. Only re-render on a change.
    const next = transcriptByAgent[agentId];
    if (
      next.messages !== prev.messages ||
      next.streamingText !== prev.streamingText ||
      next.streamingThinking !== prev.streamingThinking ||
      next.queue !== prev.queue ||
      next.compaction !== prev.compaction
    ) {
      renderMessages();
    }
  }
}

/** Streaming deltas arrive faster than frames; re-rendering the bubble
 *  (markdown over the whole accumulated text, then a layout to follow the
 *  bottom) once per frame instead of once per delta keeps up with any rate.
 *  It also means a hidden tab, where frames don't run, does no work until
 *  it's shown again. The frame reads the state as of then, so nothing is
 *  lost; a full render in between (message end, tool call) just makes the
 *  frame's update a no-op. */
const pendingStreamKinds = new Set();
let streamFrame = null;
const requestFrame = window.requestAnimationFrame?.bind(window) ?? ((cb) => setTimeout(cb, 16));
function scheduleStreamingUpdate(kind) {
  pendingStreamKinds.add(kind);
  if (streamFrame !== null) return;
  streamFrame = requestFrame(() => {
    streamFrame = null;
    const kinds = [...pendingStreamKinds];
    pendingStreamKinds.clear();
    const state = selectedAgentId ? transcriptByAgent[selectedAgentId] : null;
    if (!state) return;
    for (const k of kinds) {
      const text = k === "text" ? state.streamingText : state.streamingThinking;
      // The turn ended (or moved on) before this frame: the full render
      // that cleared it already drew the final message.
      if (!text) continue;
      // Hidden thinking has no bubble to update.
      if (k !== "text" && !transcriptView.thinking) continue;
      updateStreamingElement(k === "text" ? "streaming-body" : "streaming-thinking-body", text, k);
    }
  });
}

/** Update the contents of a live streaming bubble in place.
 *
 *  Assistant text (`kind = "text"`) is rendered as markdown *while it
 *  streams* via renderMessageMarkdown — the same renderer used for
 *  finalized messages (terminal layout, or browser flow for math). On each
 *  delta we re-run the renderer over the full accumulated text and swap
 *  the bubble's innerHTML in one shot,
 *  appending a blinking cursor. This is what makes headings, lists,
 *  code fences and tables appear incrementally instead of showing raw
 *  markdown that flips to rendered output only at the very end.
 *
 *  Ordinary Markdown uses the cheap terminal line builder; math uses
 *  sanitized flow HTML with cached KaTeX output for completed equations.
 *
 *  Thinking uses the same Markdown renderer, inside an eight-line preview.
 *
 *  If the element doesn't exist yet (first delta of a turn), fall back
 *  to a single full render that creates it. */
function updateStreamingElement(elementId, text, kind) {
  const el = document.getElementById(elementId);
  if (!el) {
    renderMessages();
    return;
  }

  // Decide BEFORE mutating the DOM whether to follow. A single markdown
  // re-render can add many lines at once (a paragraph reflows, a table
  // or code block appears), so measuring after the swap would see the
  // fresh content as a gap and wrongly detach. `isFollowingBottom` also
  // folds in any scroll-up the user made since the last frame, so a
  // wheel notch isn't undone by the next token.
  const $m = document.getElementById("messages");
  const wasFollowing = $m
    ? shouldStickToBottom({
        scrollHeight: $m.scrollHeight,
        clientHeight: $m.clientHeight,
        following: isFollowingBottom(),
      })
    : false;

  if (kind === "text") {
    // Streaming markdown: re-render the whole accumulated text and swap
    // it in with a trailing cursor. Guard on unchanged text so repeat
    // events don't do needless work.
    const last = el.__pirStreamText ?? "";
    if (text === last) return;
    const cursor =
      '<span class="animate-pulse text-base16-green streaming-cursor">\u258a</span>';
    // The markdown render is the live streaming hot path; if it ever
    // throws (bad partial token, missing global, etc.) we must NOT let
    // the exception bubble up — that would kill this and every
    // subsequent delta, leaving the bubble frozen until the turn ends.
    // Fall back to escaped plain text so streaming keeps flowing.
    let rendered;
    try {
      rendered = renderMessageMarkdown(text, {
        widthCols: measureBubbleWidthCols(),
        flow: !monoFont,
        raw: rawView,
        cursor,
      });
    } catch (err) {
      console.error("streaming markdown render failed; falling back:", err);
      rendered = renderMessageMarkdown(text, { raw: true, cursor });
    }
    el.innerHTML = rendered;
    el.__pirStreamText = text;
  } else {
    if (text === el.__pirStreamText) return;
    const hadFocus = el.contains(document.activeElement);
    el.innerHTML = renderThinkingBody(text, STREAMING_THINKING_KEY, expandedItemsFor(), {
      widthCols: measureBubbleWidthCols(),
      flow: !monoFont,
    }, true);
    el.__pirStreamText = text;
    syncMessagePreviews(el);
    if (hadFocus) el.querySelector("button[data-toggle]")?.focus({ preventScroll: true });
  }

  // Outer scroll follow: only if the user is still following the bottom.
  // Avoids yanking scroll if they scrolled up to read.
  if ($m && wasFollowing) {
    jumpToBottom();
    followBottom = true;
  }
}

// --- rendering ---

function statusColor(state) {
  switch (state) {
    case "running":
    case "cloning":
    case "starting":
      return "bg-base16-green";
    case "waiting_input":
      return "bg-base16-orange";
    case "idle":
      return "bg-base16-yellow";
    case "stopped":
    case "shutdown": // stopped by server shutdown; auto-resumes on restart
      return "bg-base16-400";
    case "error":
      return "bg-base16-red";
    default:
      return "bg-base16-300";
  }
}

function isActiveState(state) {
  return state === "running" || state === "cloning" || state === "starting";
}

/** Compact agent chip (pi-cli-style horizontal footer entry).
 *
 *  v0.13.0: redesigned from a full-width sidebar row into a small
 *  horizontal pill. Same `data-agent-id` so click handling stays the
 *  same. Shows: status dot + agent name. The forked-from / model /
 *  state info still surfaces via the button's `title` (hover) so we
 *  don't lose discoverability. Forks just stack inline like any other
 *  agent -- the visual indent tree only made sense in a vertical list. */
function renderAgentRow(a, row = {}, sectionProject = a.projectName) {
  const { depth = 0, parent = null, hasChildren = false, open = false, hidden = [] } = row;
  // Name the chat's project only where it changes going down the tree.
  const projectAbove = parent ? parent.projectName : sectionProject;
  // Waiting on a watch: a hollow blue ring instead of the filled "your
  // turn" / idle dot, so chats that will wake themselves up read
  // differently from ones that won't move until you say something.
  const watches = watchCounts[a.id] || 0;
  const watching = isAwaitingWatch(a.state, watches);
  const dot = isActiveState(a.state) ? `${statusColor(a.state)} pulse-dot`
    : watching ? "border-2 border-base16-blue"
    : statusColor(a.state);
  const activity = currentActivity[a.id];
  const stateLabel =
    a.state === "cloning" ? "cloning"
    : a.state === "error" ? `error: ${(a.errorMessage || "").slice(0, 40)}`
    // "shutdown" must win over any stale activity: an agent aborted
    // mid-tool won't emit tool_execution_end, so `activity` can linger
    // and otherwise show "▶ <tool>" instead of "restarting".
    : a.state === "shutdown" ? "restarting"
    : activity ? `▶ ${activity.tool}`
    : watching ? `waiting on ${watches} watch${watches === 1 ? "" : "es"}`
    : a.state === "waiting_input" ? "your turn"
    : a.state;
  const titleParts = [
    a.name,
    a.model || "default",
    `state: ${stateLabel}`,
    a.launchedBy ? `launched by ${agents.find((x) => x.id === a.launchedBy)?.name ?? a.launchedBy}` : null,
    a.parentAgentId ? `forked from ${a.parentAgentId}` : null,
  ].filter(Boolean);
  const isActive = a.id === selectedAgentId;
  // Active state: very subtle colored tint + bold colored text.
  // Earlier `bg-base16-cyan/25` looked like a saturated sage-green
  // block on light themes (user said "too bright"). Pi-cli's
  // emphasis convention is mostly TYPOGRAPHY (color + weight) rather
  // than fills, so the active chip leans on the same: cyan bold
  // text + a small ~10% color wash that's just enough to mark the
  // chip as a selection without dominating the footer.
  const activeClass = isActive
    ? "bg-base16-cyan/10 text-base16-cyan font-semibold"
    : "text-base16-600 hover:bg-base16-300/40";
  // "?" glyph: an extension fired AskUserQuestion (or similar) for this
  // agent and is waiting for the user to answer. Pulses to draw the eye.
  const needsAnswer = agentHasPendingExtensionUI(a.id);
  // "!" glyph: the agent's needs document is non-empty — it has written
  // down something it needs from you (side-panel.js).
  const hasNeeds = sidePanel.has(a.id);
  // A closed tree still has to say what is going on inside it: how many
  // chats it hides, whether the open chat is one of them, and whether any
  // of them is working, has failed or is waiting on an answer.
  const hiddenNeedsAnswer = hidden.some((h) => agentHasPendingExtensionUI(h.id));
  const hiddenHasSelected = hidden.some((h) => h.id === selectedAgentId);
  const hiddenWorking = hidden.filter((h) => isActiveState(h.state)).length;
  const hiddenFailed = hidden.filter((h) => h.state === "error").length;
  const hiddenColor =
    hiddenHasSelected ? "text-base16-cyan font-semibold"
    : hiddenFailed > 0 ? "text-base16-red"
    : hiddenWorking > 0 ? "text-base16-green"
    : "text-base16-500";
  const hiddenTitle = hidden.length === 0 ? "" : [
    `${hidden.length} chat${hidden.length === 1 ? "" : "s"} under it`,
    hiddenWorking > 0 ? `${hiddenWorking} working` : null,
    hiddenFailed > 0 ? `${hiddenFailed} failed` : null,
    hiddenNeedsAnswer ? "one is waiting on you" : null,
    hiddenHasSelected ? "including the open chat" : null,
  ].filter(Boolean).join(", ");
  const toggle = hasChildren
    ? `<button
        class="flex-none w-4 py-1 text-xs text-base16-500 hover:text-base16-700 cursor-pointer"
        data-agent-toggle="${a.id}"
        aria-expanded="${open}"
        title="${open ? "hide" : "show"} the chats under ${escHtml(a.name)}"
        aria-label="${open ? "hide" : "show"} the chats under ${escHtml(a.name)}"
      >${open ? "▾" : "▸"}</button>`
    : '<span class="flex-none w-4"></span>';
  // "•" glyph: an extension sent this agent a notification while you were
  // looking at another chat. Not blocking (unlike "?"), so it doesn't
  // pulse — it just says "there's a toast waiting when you switch".
  const pendingNotify = extensionUI.pendingFor(a.id);
  const notifyColor =
    pendingNotify?.severity === "error" ? "text-base16-red"
    : pendingNotify?.severity === "warn" ? "text-base16-yellow"
    : "text-base16-blue";
  // "2/5": how far through its todo list this chat is, for chats that keep
  // one (a todo extension's widget — see extension-ui.js todoProgress).
  // Shown for every chat, not just the open one, which is the point: it's
  // how you tell at a glance which of a dozen agents is nearly done and
  // which has barely started. Yellow while something is in progress, green
  // once everything is ticked off.
  const todos = extensionUI.todoProgressFor(a.id);
  const todoColor =
    todos && todos.done === todos.total ? "text-base16-green"
    : todos && todos.active > 0 ? "text-base16-yellow"
    : "text-base16-500";
  // Vertical row: full-width, chat name on its own line, with rename and
  // archive/unarchive toggles that appear on hover. Archived chats are
  // dimmed so it's clear they're tucked away.
  const archiveLabel = a.archived ? "unarchive" : "archive";
  const nestedCount = hasChildren ? nestedAgents(agents, a.id).length : 0;
  const archiveScope =
    nestedCount > 0 ? ` and the ${nestedCount} chat${nestedCount === 1 ? "" : "s"} under it` : "";
  const archiveGlyph = a.archived ? "↩" : "✕";
  const dimClass = a.archived ? "opacity-50" : "";
  return `
    <div class="group flex items-center rounded ${activeClass} ${dimClass}" data-agent-row="${a.id}" data-agent-depth="${depth}"${depth > 0 ? ` style="margin-left:${depth * 0.75}rem"` : ""}>
      ${toggle}
      <button
        class="flex items-center gap-1.5 pl-0.5 pr-2 py-1 flex-1 min-w-0 cursor-pointer text-sm font-mono text-left"
        data-agent-id="${a.id}"
        title="${escHtml(
          titleParts.join(" — ") +
            (hiddenTitle ? ` — ${hiddenTitle}` : "") +
            (needsAnswer ? " — waiting on you" : "") +
            (hasNeeds ? " — has something it needs from you" : "") +
            (pendingNotify ? ` — ${pendingNotify.count} notification(s) waiting` : "") +
            (todos
              ? ` — todos: ${todos.done}/${todos.total} done` +
                (todos.active > 0 ? `, ${todos.active} in progress` : "")
              : ""),
        )}"
      >
        <span class="w-2 h-2 rounded-full flex-none ${dot}"${watching ? ' data-watching="1"' : ""}></span>
        ${a.parentAgentId ? '<span class="text-base16-500 text-xs flex-none">↳</span>' : ""}
        <span class="truncate${a.pending ? " italic" : ""}">${escHtml(a.name)}</span>
        ${a.projectName !== projectAbove ? `<span class="text-base16-500 text-[10px] flex-none" title="in project ${escHtml(a.projectName)}">${escHtml(a.projectName)}</span>` : ""}
        ${hidden.length > 0 ? `<span class="${hiddenColor}${hiddenWorking > 0 ? " pulse-dot" : ""} text-[10px] flex-none tabular-nums" data-agent-hidden="${a.id}">+${hidden.length}</span>` : ""}
        ${!needsAnswer && hiddenNeedsAnswer ? '<span class="text-base16-yellow text-xs pulse-dot flex-none">?</span>' : ""}
        ${needsAnswer ? '<span class="text-base16-yellow text-xs pulse-dot flex-none">?</span>' : ""}
        ${hasNeeds && !needsAnswer ? `<span class="text-base16-yellow text-xs font-bold flex-none" data-agent-needs="${a.id}" aria-hidden="true">!</span>` : ""}
        ${pendingNotify ? `<span class="${notifyColor} text-xs flex-none" aria-hidden="true">•</span>` : ""}
        ${todos ? `<span class="${todoColor} text-[10px] flex-none ml-auto tabular-nums" data-todo-progress="${a.id}">${todos.done}/${todos.total}</span>` : ""}
      </button>
      ${a.pending ? "" : `<button
        class="flex-none px-1 py-1 text-xs text-base16-500 hover:text-base16-cyan cursor-pointer md:opacity-0 md:group-hover:opacity-100 focus:opacity-100"
        data-agent-rename="${a.id}"
        title="rename this chat"
        aria-label="rename chat"
      >✎</button>
      <button
        class="flex-none px-1.5 py-1 text-xs text-base16-500 hover:text-base16-orange cursor-pointer md:opacity-0 md:group-hover:opacity-100 focus:opacity-100"
        data-agent-archive="${a.id}"
        data-archived="${a.archived ? "1" : "0"}"
        title="${archiveLabel} this chat${archiveScope}"
        aria-label="${archiveLabel} chat${archiveScope}"
      >${archiveGlyph}</button>`}
    </div>
  `;
}

function renderAgentList() {
  // Cheap enough to redo here: keeps the tab title fresh when a rename or
  // project switch arrives over the WS without touching the header.
  updateDocumentTitle();
  if (projects.length === 0) {
    $agentList.innerHTML =
      '<div class="text-base16-500 text-sm italic px-1 py-1.5">no projects yet</div>';
    $agentList.__pirHtml = null;
    return;
  }

  // Group agents by project. Projects with no agents still render so the
  // user can see them and click `@name` in the input to add one.
  const agentsByProject = new Map();
  for (const p of projects) agentsByProject.set(p.name, []);
  for (const a of agents) {
    if (!agentsByProject.has(a.projectName)) agentsByProject.set(a.projectName, []);
    agentsByProject.get(a.projectName).push(a);
  }
  // A chat is drawn under the chat that launched it, in that chat's
  // project section even when its own project is a different one: the tree
  // is what says whose helper it is. Archived chats are left out of the
  // trees unless the toggle is on, and what they launched moves up to the
  // top level.
  const treesByProject = new Map();
  for (const tree of buildAgentForest(agents.filter((a) => showArchived || !a.archived))) {
    const name = tree.agent.projectName;
    if (!treesByProject.has(name)) treesByProject.set(name, []);
    treesByProject.get(name).push(tree);
  }

  // Vertical layout: each project is a section stacked top-to-bottom.
  // The project name header is a clickable "select project" affordance
  // (also a collapse toggle via the chevron); its chats are listed
  // vertically beneath it. Archived chats are hidden unless the global
  // `showArchived` toggle is on.
  const sections = projects
    .slice()
    .sort((a, b) => {
      // scratchpad always last; others alphabetical
      if (a.name === "scratchpad") return 1;
      if (b.name === "scratchpad") return -1;
      return a.name.localeCompare(b.name);
    })
    .map((p) => {
      const allAgents = (agentsByProject.get(p.name) ?? []);
      const archivedCount = allAgents.filter((a) => a.archived).length;
      const trees = treesByProject.get(p.name) ?? [];
      const chatCount = trees.reduce((n, tree) => n + 1 + descendants(tree).length, 0);
      // This project's chats that are drawn in another project's section.
      const here = new Set(trees.flatMap((tree) => [tree.agent, ...descendants(tree)]));
      const elsewhere = allAgents.filter((a) => (showArchived || !a.archived) && !here.has(a)).length;
      const isSelected = selectedProjectName === p.name;
      const isCollapsed = collapsedProjects.has(p.name);
      const subtitle = p.repoUrl
        ? p.repoUrl.replace(/^https?:\/\//, "")
        : p.name === "scratchpad"
          ? "default (bare)"
          : "bare";
      const rowsHtml = trees.length > 0
        ? trees
            .flatMap((tree) => flattenTree(tree, expandedAgents))
            .map((row) => renderAgentRow(row.agent, row, p.name))
            .join("")
        : elsewhere > 0
          ? `<div class="text-xs text-base16-500 italic px-2 py-1">${elsewhere} chat${elsewhere === 1 ? "" : "s"} under ${elsewhere === 1 ? "its" : "their"} launcher in another project</div>`
          : `<div class="text-xs text-base16-500 italic px-2 py-1">no chats — type <code class="text-base16-orange">@name</code></div>`;
      const delBtn =
        p.name === "scratchpad"
          ? ""
          : `<button class="flex-none text-base16-500 hover:text-base16-red text-xs cursor-pointer px-1" data-project-delete="${escHtml(p.name)}" title="delete project">×</button>`;
      const chevron = isCollapsed ? "▸" : "▾";
      const archivedNote =
        !showArchived && archivedCount > 0
          ? `<span class="text-[10px] text-base16-500 whitespace-nowrap">(${archivedCount} archived)</span>`
          : "";
      // The selected project is where a new `@name` chat will be created,
      // so make it unmistakable: a solid left accent bar, a stronger tinted
      // background, an accent-colored name, and an explicit "new chats here"
      // badge. Everything else stays quiet so the selection stands out.
      const selectedBadge = isSelected
        ? `<span class="flex-none text-[9px] uppercase tracking-wide font-semibold text-base16-cyan bg-base16-cyan/15 rounded px-1 py-px whitespace-nowrap" title="new @name chats are created here">new chats here</span>`
        : "";
      return `
        <div class="flex flex-col gap-0.5">
          <div class="flex items-center gap-1 pr-1 py-1 rounded ${isSelected ? "bg-base16-cyan/15 border-l-2 border-base16-cyan pl-0.5" : "border-l-2 border-transparent pl-0.5 hover:bg-base16-300/20"}">
            <button
              class="flex-none text-base16-500 hover:text-base16-700 text-xs cursor-pointer w-4"
              data-project-toggle="${escHtml(p.name)}"
              title="collapse/expand"
            >${chevron}</button>
            <button
              class="flex items-baseline gap-1.5 cursor-pointer flex-1 min-w-0 text-left"
              data-project-select="${escHtml(p.name)}"
              title="${escHtml(subtitle + " · " + chatCount + " chat" + (chatCount === 1 ? "" : "s"))}"
            >
              <span class="${isSelected ? "text-base16-cyan" : "text-base16-700"} font-bold font-mono text-sm truncate">${escHtml(p.name)}</span>
              ${archivedNote}
            </button>
            ${selectedBadge}
            ${delBtn}
          </div>
          ${isCollapsed ? "" : `<div class="flex flex-col gap-0.5 pl-1">${rowsHtml}</div>`}
        </div>
      `;
    })
    .join("");

  // The list is re-rendered on every tool call and by the once-a-second
  // activity ticker; most of those don't change it. Skip rebuilding (and
  // re-binding) the DOM then, which also keeps hover/focus intact.
  if ($agentList.__pirHtml === sections) return;
  $agentList.__pirHtml = sections;
  $agentList.innerHTML = sections;

  $agentList.querySelectorAll("[data-agent-id]").forEach((btn) => {
    btn.addEventListener("click", () => selectAgent(btn.dataset.agentId));
  });
  $agentList.querySelectorAll("[data-agent-toggle]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleAgentExpanded(btn.dataset.agentToggle);
    });
  });
  $agentList.querySelectorAll("[data-agent-rename]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      promptRenameAgent(btn.dataset.agentRename);
    });
  });
  $agentList.querySelectorAll("[data-agent-archive]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = btn.dataset.agentArchive;
      const nextArchived = btn.dataset.archived !== "1";
      setAgentArchived(id, nextArchived);
    });
  });
  $agentList.querySelectorAll("[data-project-toggle]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleProjectCollapsed(btn.dataset.projectToggle);
    });
  });
  $agentList.querySelectorAll("[data-project-select]").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectProject(btn.dataset.projectSelect);
    });
  });
  $agentList.querySelectorAll("[data-project-delete]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      deleteProject(btn.dataset.projectDelete);
    });
  });
}

/** Toggle a chat's archived flag via the server. Archiving takes the chats
 *  nested under it along; unarchiving brings back only the chat itself.
 *  Optimistically updates the local records so the UI reacts immediately; the WS `agent_updated`
 *  broadcast keeps other tabs in sync. */
async function setAgentArchived(id, archived) {
  if (isPendingChat(id)) return;
  const ids = new Set([id, ...(archived ? nestedAgents(agents, id).map((a) => a.id) : [])]);
  // By id, since a WS update replaces the records while the request is out.
  const mark = (value) => {
    for (const a of agents) if (ids.has(a.id)) a.archived = value;
    renderAgentList();
  };
  mark(archived);
  try {
    const res = await fetch(`/api/agents/${id}/archive`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ archived }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      alert(data.error || "Failed to update archive state");
      // Revert optimistic change on failure.
      mark(!archived);
    }
  } catch (err) {
    mark(!archived);
    alert("Failed to update archive state: " + err.message);
  }
}

/** Ask for a new chat name and push it to the server.
 *
 *  Renaming is display-only server-side: the worktree, branch, session
 *  files and id all keep the slug they were created with. That's the
 *  point -- "flaky-test-hunt" can become "pr-42" once you know
 *  what the chat is actually about, without touching the work in flight.
 *
 *  `newName` (from `/rename <name>`) skips the prompt. */
async function promptRenameAgent(id, newName) {
  const agent = agents.find((a) => a.id === id);
  if (!agent || agent.pending) return;
  const name = (newName ?? window.prompt("Rename chat to:", agent.name) ?? "").trim();
  if (!name || name === agent.name) return;

  // Optimistic: the WS `agent_updated` broadcast keeps other tabs in sync,
  // and re-renders this one with the server's canonical value.
  const previous = agent.name;
  agent.name = name;
  renderAgentList();
  if (id === selectedAgentId) renderAgentHeader();
  try {
    const res = await fetch(`/api/agents/${id}/rename`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      agent.name = previous;
      renderAgentList();
      if (id === selectedAgentId) renderAgentHeader();
      alert(data.error || "Failed to rename chat");
    }
  } catch (err) {
    agent.name = previous;
    renderAgentList();
    if (id === selectedAgentId) renderAgentHeader();
    alert("Failed to rename chat: " + err.message);
  }
}

function toggleProjectCollapsed(name) {
  if (collapsedProjects.has(name)) collapsedProjects.delete(name);
  else collapsedProjects.add(name);
  persistCollapsed();
  renderAgentList();
}

function selectProject(name) {
  selectedProjectName = name;
  renderAgentList();
  updateInputPlaceholder();
  updateDocumentTitle();
}

/** Keep the browser tab title in sync with what's on screen:
 *  `pirouette--<project>--<chat>`. Called from renderAgentHeader (which
 *  runs on selection, rename and agent-list refreshes) and selectProject. */
function updateDocumentTitle() {
  const agent = agents.find((a) => a.id === selectedAgentId);
  document.title = agent
    ? formatDocumentTitle(agent.projectName, agent.name)
    : formatDocumentTitle(selectedProjectName, null);
}

/** Format token counts like pi's footer: 0–1k raw, 1–10k `1.2k`, 10k–999k
 *  `42k`, 1M+ `1.2M`. */
function formatTokens(n) {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Left side of the pi-cli stats line: tokens + cost + context %.
 *  Same ordering / glyphs as pi's TUI footer:
 *    ↑input ↓output R<cacheRead> W<cacheWrite> $cost  <ctx%>/<ctxWindow>
 *  Context is omitted if we don't know the window; individual token parts
 *  are omitted when zero. The model + thinking-level used to live at the
 *  end of this line; v0.13.6 split them out to a separate right-aligned
 *  span (`formatModelLine`). */
/** Build the parts list for the stats line. v0.13.12: returns an array
 *  of small strings (one per logical group) so the renderer can emit
 *  them as separate `<span class="info-part">` elements. On desktop
 *  CSS joins them inline with `·` separators; on mobile (drawer) each
 *  part lands on its own line. */
function formatStatsParts(stats) {
  const parts = [];
  const t = stats.tokens;
  const toks = [];
  if (t.input) toks.push(`↑${formatTokens(t.input)}`);
  if (t.output) toks.push(`↓${formatTokens(t.output)}`);
  if (t.cacheRead) toks.push(`R${formatTokens(t.cacheRead)}`);
  if (t.cacheWrite) toks.push(`W${formatTokens(t.cacheWrite)}`);
  if (toks.length) parts.push(toks.join(" "));
  if (stats.cost) parts.push(`$${stats.cost.toFixed(3)}`);
  if (stats.contextWindow) {
    const pct = stats.contextPercent;
    const pctStr = pct == null ? "?" : `${pct.toFixed(1)}%`;
    parts.push(`${pctStr}/${formatTokens(stats.contextWindow)}`);
  }
  return parts;
}

/** Right-side parts: `(provider) model` and (optionally) `thinking: level`.
 *  Two items so the model id and reasoning effort land on different
 *  lines on mobile. */
function formatModelParts(stats) {
  if (!stats.model) return [];
  const provider = stats.model.provider ? `(${stats.model.provider}) ` : "";
  const name = stats.model.id || "";
  const modelStr = `${provider}${name}`;
  const out = [];
  if (modelStr) out.push(modelStr);
  if (
    stats.thinkingLevel &&
    stats.thinkingLevel !== "off" &&
    stats.model.reasoning
  ) {
    out.push(`thinking: ${stats.thinkingLevel}`);
  }
  return out;
}

/** Legacy string formatters (kept for tests + any plain-text fallback).
 *  Identical output to the pre-0.13.12 implementations. */
function formatStatsLine(stats) {
  return formatStatsParts(stats).join("  ");
}
function formatModelLine(stats) {
  return formatModelParts(stats).join(" · ");
}

/** Render a list of strings as `<span class="info-part">` elements.
 *  Used for the identity line and the stats+model line. The `info-part`
 *  CSS handles inline-vs-block layout and the dot separator. */
function renderInfoParts(parts) {
  return parts
    .filter((p) => p != null && p !== "")
    .map((p) => `<span class="info-part">${escHtml(String(p))}</span>`)
    .join("");
}

/** Matches pi's color bands: error > 90%, warning > 70%, neutral otherwise. */
function statsColorClass(pct) {
  if (pct == null) return "text-base16-500";
  if (pct > 90) return "text-base16-red";
  if (pct > 70) return "text-base16-orange";
  return "text-base16-500";
}

function renderAgentHeader() {
  const agent = agents.find((a) => a.id === selectedAgentId);
  updateDocumentTitle();
  // The badge is per-model, so it follows the selected agent (and its live
  // model) rather than only changing when a `fast_mode` envelope arrives.
  renderFastModeBadge();
  // v0.13.8: agent name + status hidden in the header. $agentName /
  // $agentStatus DOM nodes still exist (display: hidden) so existing
  // code that touches their textContent stays a no-op rather than a
  // crash; we just don't visually render the values anywhere.
  if (!agent || agent.pending) {
    // A chat still being created has a name but nothing to act on yet.
    if ($agentTitle) $agentTitle.textContent = agent ? agent.name : "";
    $agentInfo.textContent = agent ? `${agent.projectName} · creating…` : "";
    $agentStats.textContent = "";
    // Hide every action pill when no agent is selected.
    if ($interruptBtn) $interruptBtn.classList.add("hidden");
    if ($backgroundBtn) $backgroundBtn.classList.add("hidden");
    $stopBtn.classList.add("hidden");
    $resumeBtn.classList.add("hidden");
    $deleteBtn.classList.add("hidden");
    $rawBtn.classList.add("hidden");
    $viewBtn.classList.add("hidden");
    $forkBtn.classList.add("hidden");
    $modelBtn.classList.add("hidden");
    $thinkingBtn.classList.add("hidden");
    return;
  }

  // Header title: currently-selected chat name (with project).
  if ($agentTitle) $agentTitle.textContent = agent.name;

  // Re-show the always-applicable pills now that we have an agent.
  // (stop/resume/delete still toggle below based on agent state.)
  $rawBtn.classList.remove("hidden");
  $viewBtn.classList.remove("hidden");
  $forkBtn.classList.remove("hidden");
  $modelBtn.classList.remove("hidden");
  $thinkingBtn.classList.remove("hidden");

  // Build the footer's left-side identity line: project · branch ·
  // worktree · thinking · id. Model lives on the right side (next
  // to the token stats) so it's intentionally omitted here.
  // v0.13.12: emitted as `<span class="info-part">` elements so CSS
  // can lay them out inline (desktop) or stacked (mobile drawer).
  const parts = [];
  parts.push(agent.projectName);
  if (agent.branchName) parts.push(agent.branchName);
  parts.push(shortenPath(agent.worktreePath));
  if (agent.thinkingLevel && agent.thinkingLevel !== "off") {
    parts.push(`thinking: ${agent.thinkingLevel}`);
  }
  if (agent.createdAt) parts.push(relTime(new Date(agent.createdAt).getTime()));
  parts.push(`id: ${agent.id}`);
  $agentInfo.innerHTML = renderInfoParts(parts);
  $agentInfo.title = `project: ${agent.projectName}\nworktree: ${agent.worktreePath}`;

  // Build the footer's right-side combined stats+model parts list.
  // v0.13.12: emitted as separate spans (one per logical group:
  // token counters, cost, context %, model, thinking) so they wrap
  // cleanly on mobile.
  const stats = statsByAgent[agent.id];
  let rightParts;
  if (stats) {
    rightParts = [...formatStatsParts(stats), ...formatModelParts(stats)];
    $agentStats.className = `truncate flex-none ${statsColorClass(stats.contextPercent)}`;
  } else {
    rightParts = agent.model ? [agent.model] : [];
    $agentStats.className = "text-base16-500 truncate flex-none";
  }
  $agentStats.innerHTML = renderInfoParts(rightParts);

  const running = agent.state !== "stopped" && agent.state !== "shutdown";
  $stopBtn.classList.toggle("hidden", !running);
  // Interrupt only makes sense mid-turn; hiding it otherwise keeps the
  // header honest about what Escape will do right now.
  if ($interruptBtn) $interruptBtn.classList.toggle("hidden", agent.state !== "running");
  // "background" only while a bash command is running: it moves the
  // command out of the tool call (it keeps running) so the agent can
  // carry on, where interrupt would kill it.
  if ($backgroundBtn) {
    $backgroundBtn.classList.toggle(
      "hidden",
      agent.state !== "running" || runningBashCount(agent.id) === 0,
    );
  }
  $resumeBtn.classList.toggle(
    "hidden",
    agent.state !== "stopped" && agent.state !== "shutdown" && agent.state !== "error",
  );
  $deleteBtn.classList.remove("hidden");

  // Send-mode toggle visibility tracks the agent's state. Done here (rather
  // than only on event arrival) so every header refresh keeps the input
  // bar in sync — e.g. switching to a streaming agent shows the toggle
  // immediately.
  renderSendModeButton();
}

// Sentinel keys for the placeholder "select an agent" / "no messages yet"
// states. Treated like normal blocks during reconciliation so they slot in
// without rebuilding the container.
const PLACEHOLDER_SELECT_KEY = "placeholder:select";
const PLACEHOLDER_EMPTY_KEY = "placeholder:empty";
const PLACEHOLDER_LOADING_KEY = "placeholder:loading";

/** Agent whose transcript should open pinned to the bottom.
 *
 *  `#messages` is a single scroll container shared by every chat, so its
 *  `scrollTop` survives an agent switch. Without this, selecting a chat
 *  while scrolled up in the previous one dropped you into the middle of
 *  the new one at the same pixel offset — and the near-bottom check in
 *  renderMessages, which measures the *outgoing* chat's scroll position,
 *  agreed you weren't following along and left you there.
 *
 *  Set on selection, honoured by every render until the real transcript
 *  (not the "loading…" placeholder) has been painted, so the bottom we
 *  land on is the bottom of the fetched history rather than of whatever
 *  was in the cache. Cleared early if the user scrolls in the meantime. */
let pinBottomAgentId = null;

/** Bumped on every user scroll gesture in the transcript, so a deferred
 *  scroll-to-bottom can tell whether the user moved under it. */
let userScrollSeq = 0;

/** Is the user following the bottom of the transcript (auto-scroll on new
 *  content)? Sticky: cleared by any upward scroll, set again by reaching
 *  the bottom. See `nextFollowState` in render.js. */
let followBottom = true;
/** `$messages.scrollTop` as of the last time we looked, so an upward move
 *  by the user can be told apart from our own jumps (which only go down). */
let lastScrollTop = null;
let lastScrollHeight = null;
let lastClientHeight = null;

/** Fold the current scroll position into `followBottom` and return it.
 *  Called on every `scroll` event and again right before any auto-scroll,
 *  because a WebSocket delta can land after the user moved the view but
 *  before the browser dispatched the `scroll` event for it. */
function isFollowingBottom() {
  followBottom = nextFollowState({
    following: followBottom,
    scrollTop: $messages.scrollTop,
    lastScrollTop,
    scrollHeight: $messages.scrollHeight,
    lastScrollHeight,
    clientHeight: $messages.clientHeight,
    lastClientHeight,
  });
  lastScrollTop = $messages.scrollTop;
  lastScrollHeight = $messages.scrollHeight;
  lastClientHeight = $messages.clientHeight;
  return followBottom;
}

/** Programmatic jump to the bottom, recorded so it isn't mistaken for a
 *  user scroll. */
function jumpToBottom() {
  $messages.scrollTop = $messages.scrollHeight;
  lastScrollTop = $messages.scrollTop;
  lastScrollHeight = $messages.scrollHeight;
  lastClientHeight = $messages.clientHeight;
}

/** The user signalled they want to read history: stop following now,
 *  before the scroll itself lands (smooth wheel scrolling animates over
 *  several frames, and a streaming delta that jumps to the bottom mid-
 *  animation cancels it — that was the jitter). */
function stopFollowingBottom() {
  followBottom = false;
  pinBottomAgentId = null;
  userScrollSeq += 1;
}

// --- pi-md width measurement ---
//
// The pi-tui-style markdown renderer takes a character-column count
// and produces pre-wrapped text with literal box-drawing chars. To
// match the rendered output to the actual bubble width we measure
// the monospace character width once, then divide the bubble's
// inner pixel-width by it.
//
// The bubble is `max-w-[90%]` of the `#messages` container, minus
// the bubble's own px-4 padding (16 px each side). We probe by
// rendering a hidden `<pre class="pi-md">` with 80 `x` characters
// and reading getBoundingClientRect().
//
// Memoized; reset whenever theme/font changes (handled via the
// ResizeObserver triggering on the messages container, which fires
// on any layout-relevant change).
let _piMdCharWidthPx = null;
function piMdCharWidthPx() {
  if (_piMdCharWidthPx !== null) return _piMdCharWidthPx;
  const probe = document.createElement("pre");
  probe.className = "pi-md";
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  probe.style.left = "-9999px";
  probe.style.top = "0";
  probe.style.whiteSpace = "pre";
  probe.textContent = "x".repeat(80);
  document.body.appendChild(probe);
  const w = probe.getBoundingClientRect().width / 80;
  probe.remove();
  // Fallback when the font is still loading and the probe measured
  // a fallback font (often ~7.2px for 14px text). Keep going; the
  // ResizeObserver will rerender once the webfont swaps in and the
  // probe gives a different value next time.
  _piMdCharWidthPx = w > 0 ? w : 8;
  return _piMdCharWidthPx;
}

/** Char-capacity of the assistant bubble at the current width.
 *
 *  Bubble is `max-w-[90%]` of the messages column. Subtract the
 *  bubble's px-4 padding (16 px) on each side. Then divide by char
 *  width. Floor for safety.
 *
 *  Returns at least 20 (very narrow phones); cap at 200 so a huge
 *  desktop window doesn't force tables to draw extra-wide just
 *  because they can — pi's TUI gets clamped by the terminal so
 *  matching the typical 80–120 range feels right. */
function measureBubbleWidthCols() {
  const containerWidth = $messages.clientWidth;
  if (!containerWidth) return 80;
  const bubblePx = containerWidth * 0.9 - 16 * 2;
  const charPx = piMdCharWidthPx();
  if (charPx <= 0) return 80;
  const cols = Math.floor(bubblePx / charPx);
  return Math.min(200, Math.max(20, cols));
}

/** Last-rendered width-cols, so the ResizeObserver below can no-op
 *  on layout reshuffles that don't actually change the column count. */
let _lastRenderWidthCols = null;
const _tmpl = document.createElement("template");

function renderMessages() {
  // Build the desired list of blocks (key + html) for the current state.
  // Placeholders share the same shape so the diff loop below has a single
  // path — no special-cased innerHTML rewrites that would force a flash.
  let blocks;
  if (!selectedAgentId) {
    // v0.13.12: dropped the verbose "select an agent from the footer..."
    // placeholder. The chip strip / drawer is self-explanatory.
    blocks = [];
  } else {
    const state = stateFor(selectedAgentId);
    const isEmpty =
      state.messages.length === 0 &&
      state.pending.length === 0 &&
      !state.streamingText &&
      !state.streamingThinking;
    if (isEmpty) {
      // Distinguish two empty cases:
      //   - history is still being fetched -> "loading..." so the user
      //     gets immediate feedback that their tap landed (matters on
      //     mobile where REST roundtrips can be a few seconds);
      //   - history is loaded and genuinely empty -> the original
      //     "send one below" prompt.
      // historyLoaded[id] is set to true by fetchHistory on success and
      // by agent_session_reset for a freshly-emptied session.
      const loaded = !!historyLoaded[selectedAgentId];
      if (!loaded) {
        blocks = [{
          key: PLACEHOLDER_LOADING_KEY,
          html: '<div data-msg-key="placeholder:loading" class="text-base16-500 text-xs italic text-center mt-8">loading conversation…</div>',
        }];
      } else {
        blocks = [{
          key: PLACEHOLDER_EMPTY_KEY,
          html: '<div data-msg-key="placeholder:empty" class="text-base16-500 text-xs italic text-center mt-8">no messages yet — send one below</div>',
        }];
      }
    } else {
      // `agentId` enables `enhanceImagePaths` in transcript.js to
      // rewrite relative image refs in assistant markdown to
      // /api/agents/<id>/file?path=...
      //
      // `widthCols` is the current char-capacity of the assistant
      // bubble. Passing it triggers the pi-tui box-drawing renderer
      // (renderMarkdownPi) instead of the flow-layout marked HTML.
      // Width is re-measured on resize via the ResizeObserver below.
      const cols = measureBubbleWidthCols();
      _lastRenderWidthCols = cols;
      const total = state.messages.length;
      let start = windowStartByAgent[selectedAgentId];
      if (start === undefined || start > total) {
        start = Math.max(0, total - TRANSCRIPT_WINDOW);
        // Don't strand a handful of messages behind the button.
        if (start < 20) start = 0;
        windowStartByAgent[selectedAgentId] = start;
      }
      blocks = renderTranscriptBlocks(state, expandedItemsFor(), {
        startIndex: start,
        rawAssistant: rawView,
        view: transcriptView,
        agentId: selectedAgentId,
        widthCols: cols,
        flow: !monoFont,
        agentRunning: agents.find((a) => a.id === selectedAgentId)?.state === "running",
        // Names the recipients of `pru send` calls.
        agents,
      });
    }
  }

  // Snapshot scroll state before mutating. We auto-scroll to the new
  // bottom only if the user is following it, or if we just switched into
  // this agent. This keeps the view stable when they've scrolled up to
  // read history while the agent is still working.
  const pinned = pinBottomAgentId !== null && pinBottomAgentId === selectedAgentId;
  const stick = shouldStickToBottom({
    scrollHeight: $messages.scrollHeight,
    clientHeight: $messages.clientHeight,
    following: isFollowingBottom(),
    pinned,
  });

  reconcileBlocks($messages, blocks);
  syncMessagePreviews($messages);
  passageCursor.restore();

  if (stick) scrollToBottom();

  // The pin is spent once real content has landed. While we're still
  // showing "loading…" it has to survive, so the render that swaps in the
  // fetched history also lands at the bottom.
  if (pinned && blocks.length > 0 && blocks[0].key !== PLACEHOLDER_LOADING_KEY) {
    pinBottomAgentId = null;
  }

  // Refresh the queue strip + send-mode UI now that state has potentially
  // changed (queue_update events flow through reduceEvent into
  // transcriptByAgent[agentId].queue).
  renderQueueStrip();
  renderSendModeButton();
}

/** Render the steering/follow-up queue chips above the input bar. Mirrors
 *  pi's TUI which shows pending messages so the user knows what they've
 *  already enqueued during a streaming turn. Hidden entirely when both
 *  queues are empty so the input bar stays compact. */
function renderQueueStrip() {
  if (!selectedAgentId) {
    $queueStrip.classList.add("hidden");
    $queueStrip.innerHTML = "";
    return;
  }
  const state = stateFor(selectedAgentId);
  const q = state.queue ?? { steering: [], followUp: [] };
  if (q.steering.length === 0 && q.followUp.length === 0) {
    $queueStrip.classList.add("hidden");
    $queueStrip.innerHTML = "";
    return;
  }

  // Each chip shows the message head + a short label indicating whether
  // it'll interrupt (steer) or wait (followUp). Colors mirror the
  // send-button accent: blue for steer (interrupt is the active path),
  // muted for followUp (it's deferred).
  const chip = (text, kind, index) => {
    const color =
      kind === "steering"
        ? "bg-base16-blue/15 text-base16-blue border-base16-blue/30"
        : "bg-base16-300/40 text-base16-500 border-base16-300";
    const label = kind === "steering" ? "steer" : "follow-up";
    const head = text.length > 80 ? text.slice(0, 78) + "…" : text;
    return `
      <div class="text-[10px] px-2 py-0.5 rounded border ${color} flex items-baseline gap-1.5 max-w-md" title="${escHtml(text)}">
        <span class="opacity-60">${label}</span>
        <span class="truncate">${escHtml(head)}</span>
        <button type="button" class="queue-remove shrink-0 self-center -mr-1 px-0.5 leading-none opacity-50 hover:opacity-100 cursor-pointer"
          data-kind="${kind}" data-index="${index}" title="Remove from queue" aria-label="Remove from queue">×</button>
      </div>`;
  };
  const html =
    q.steering.map((m, i) => chip(m, "steering", i)).join("") +
    q.followUp.map((m, i) => chip(m, "followUp", i)).join("");
  $queueStrip.innerHTML = html;
  $queueStrip.classList.remove("hidden");
}

/** Drop one queued message before the agent takes it (the × on a queue
 *  chip). The server answers 409 if the agent got to it first; the
 *  queue_update that follows either way redraws the strip. */
$queueStrip.addEventListener("click", async (e) => {
  const btn = e.target.closest(".queue-remove");
  if (!btn || !selectedAgentId) return;
  const agentId = selectedAgentId;
  const kind = btn.dataset.kind;
  const index = Number(btn.dataset.index);
  const text = stateFor(agentId).queue?.[kind]?.[index];
  if (text === undefined) return;
  btn.disabled = true;
  try {
    const res = await fetch(`/api/agents/${agentId}/queue/remove`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind, index, text }),
    });
    if (res.ok) {
      dropPending(agentId, [text]);
    } else if (res.status !== 409) {
      const data = await res.json().catch(() => ({}));
      alert(`Failed to remove queued message: ${data.error || res.statusText}`);
    }
  } catch (err) {
    alert(`Failed to remove queued message: ${err}`);
  } finally {
    btn.disabled = false;
  }
});

/** Show / hide / style the send-mode toggle. Visible only while the agent
 *  is actively streaming — if it's idle, sending starts a new turn and
 *  mode is moot. */
function renderSendModeButton() {
  const agent = agents.find((a) => a.id === selectedAgentId);
  const isStreaming = agent?.state === "running";
  if (!isStreaming) {
    $sendModeBtn.classList.add("hidden");
    return;
  }
  $sendModeBtn.classList.remove("hidden");
  $sendModeBtn.textContent = `mode: ${sendMode}`;
  // Steer is the "active" path (interrupt). Follow-up is the deferred path.
  $sendModeBtn.className =
    sendMode === "steer"
      ? "text-[10px] px-1 py-0.5 rounded text-base16-blue hover:bg-base16-blue/10 cursor-pointer whitespace-nowrap"
      : "text-[10px] px-1 py-0.5 rounded text-base16-500 hover:bg-base16-300/30 cursor-pointer whitespace-nowrap";
}

function toggleSendMode() {
  sendMode = sendMode === "steer" ? "followUp" : "steer";
  localStorage.setItem("pirouette-send-mode", sendMode);
  renderSendModeButton();
}

/** Diff `blocks` (array of {key, html}) against the children of `container`,
 *  reusing nodes whose html is unchanged and replacing/inserting only what
 *  actually moved. Each block's key matches the `data-msg-key` attribute on
 *  its top-level element. The previously-rendered html is cached on the
 *  node as `__pirHtml` for cheap equality checks across renders. */
function reconcileBlocks(container, blocks) {
  // Index existing children by key.
  const existing = new Map();
  for (const el of container.children) {
    const k = el.getAttribute("data-msg-key");
    if (k) existing.set(k, el);
  }

  const newKeys = new Set();
  let prev = null; // last placed node (we walk in order)
  for (const block of blocks) {
    newKeys.add(block.key);
    let node = existing.get(block.key);
    if (node) {
      // Reuse if html is unchanged. Otherwise replace the node entirely —
      // simpler than morphdom and good enough at this granularity.
      if (node.__pirHtml !== block.html) {
        _tmpl.innerHTML = block.html.trim();
        const fresh = _tmpl.content.firstElementChild;
        if (fresh) {
          fresh.__pirHtml = block.html;
          node.replaceWith(fresh);
          node = fresh;
        }
      }
    } else {
      _tmpl.innerHTML = block.html.trim();
      node = _tmpl.content.firstElementChild;
      if (!node) continue;
      node.__pirHtml = block.html;
      // Insert after `prev`, or at the start if this is the first block.
      if (prev) prev.after(node);
      else container.prepend(node);
    }
    // Ensure ordering: if the in-DOM position drifted (rare — only happens
    // when a streaming bubble flips into a finalized message), nudge it.
    if (prev) {
      if (prev.nextElementSibling !== node) prev.after(node);
    } else if (container.firstElementChild !== node) {
      container.prepend(node);
    }
    prev = node;
  }
  // Remove anything whose key disappeared.
  for (const [key, el] of existing) {
    if (!newKeys.has(key)) el.remove();
  }
}

function updateInputPlaceholder() {
  const selectedAgent = agents.find((a) => a.id === selectedAgentId);
  // Mobile gets shorter strings: the desktop versions are 50+ chars,
  // which Safari wraps inside the textarea (rows="1") and renders with
  // the first line clipped above the visible area. Shorter strings fit
  // on one line on a phone-width viewport.
  const mobile = isMobileViewport();
  if (selectedAgent) {
    $input.placeholder = mobile
      ? `message ${selectedAgent.name}…`
      : `message ${selectedAgent.name} — or @othername to redirect`;
  } else {
    $input.placeholder = mobile
      ? `@name your message…`
      : `@name your message (creates one in ${selectedProjectName} if new; "@ " to auto-name)`;
  }
}

// --- actions ---

/** Jump the transcript to the bottom, now and once more on the next frame.
 *
 *  The second pass catches height the browser only knows about after
 *  layout — images in the transcript, a webfont swapping in, a pi-md box
 *  re-measuring — which would otherwise leave us a few hundred px short of
 *  the bottom right after switching chats. Skipped if the user scrolled
 *  away in between (their pin got cleared). */
function scrollToBottom() {
  jumpToBottom();
  followBottom = true;
  const agentAtSchedule = selectedAgentId;
  const seqAtSchedule = userScrollSeq;
  requestAnimationFrame(() => {
    if (selectedAgentId !== agentAtSchedule) return;
    if (userScrollSeq !== seqAtSchedule) return;
    if (!isFollowingBottom()) return;
    jumpToBottom();
  });
}

async function selectAgent(id) {
  if (id !== selectedAgentId) passageCursor.clear();
  selectedAgentId = id;
  writeAgentHash(id);
  // Reopen on the tail of the chat, however far back it was scrolled.
  delete windowStartByAgent[id];
  // Open at the bottom: `#messages` is shared across chats, so its
  // scrollTop is still pointing wherever the previous chat was parked.
  pinBottomAgentId = id;
  followBottom = true;
  lastScrollTop = null;
  lastScrollHeight = null;
  lastClientHeight = null;
  // Park the previous agent's toasts, paint this agent's status pills and
  // release anything that queued up while we were looking elsewhere.
  extensionUI.setSelectedAgent(id);
  sidePanel.setSelectedAgent(id);
  // Also pin the sidebar selection to the agent's project so subsequent
  // @<newname> creates land where the user expects.
  const agent = agents.find((a) => a.id === id);
  if (agent) selectedProjectName = agent.projectName;
  if (agent?.state === "running") void refreshRunningBash(id);
  revealAgent(id);
  renderAgentList();
  renderAgentHeader();
  updateInputPlaceholder();
  stateFor(id);

  // Render whatever's in the local transcript cache RIGHT NOW (could be
  // empty placeholder, could be cached messages from a prior selection).
  // We do this before the await on fetchHistory below so the user gets
  // an instant visual response -- critical on mobile where the network
  // roundtrip can take a few seconds.
  renderMessages();

  // Same reasoning for the sidebar drawer on mobile: close it now so the
  // chat view is visible while we're still waiting on the history fetch.
  // Previously this happened AFTER `await fetchHistory(id)`, which meant
  // a slow connection left the drawer covering the view -- the user saw
  // their tap highlight an agent in the sidebar but no chat content,
  // then everything would jump several seconds later. Closing eagerly
  // makes the selection feel instantaneous.
  if (id && isMobileViewport()) closeSidebar();

  // Now kick off the async work. fetchHistory updates the cache and
  // re-renders if we're still on the same agent when it returns. Not
  // awaited at the top level so a slow fetch doesn't block the function.
  if (id && !historyLoaded[id]) {
    void fetchHistory(id);
  }
  if (id && !isPendingChat(id)) void fetchStats(id);

  // Don't auto-focus the input on mobile -- it would summon the on-screen
  // keyboard the moment you tap an agent, which is jarring. Desktop users
  // expect focus.
  if (!isMobileViewport()) $input.focus();
}

/** Parse the input for an `@name ` prefix, or a bare `@ ` (new chat, named
 *  by the model from the message — `name` is null then).
 *  @returns {{name: string | null, body: string} | null} */
function parseAtMention(text) {
  const m = text.match(/^@([a-zA-Z0-9_-]*)\s+([\s\S]+)$/);
  if (!m) return null;
  return { name: m[1] || null, body: m[2] };
}

/** Create a chat. `name: null` asks the server to have the chat's model
 *  name it from `autoNameFrom` (its first message). */
async function createAgentQuick(name, projectName, autoNameFrom) {
  const res = await fetch("/api/agents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(name ? { name, projectName } : { autoNameFrom, projectName }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `create failed: ${res.status}`);
  }
  const agent = await res.json();
  rememberCreatedAgent(agent);
  return agent.id;
}

/** Chats shown in the dashboard before the server has finished creating
 *  them: placeholder id → promise of the real id.
 *
 *  Creating a chat takes seconds (naming it with a model call, adding the
 *  worktree, starting the session), so an `@name` / `@ ` send doesn't wait
 *  for it. A placeholder chat appears in the sidebar at once, opened, with
 *  the message showing as sent; once the server answers, the placeholder is
 *  swapped for the real chat and the message goes out. */
const pendingChatCreations = new Map();
let pendingChatSeq = 0;

function isPendingChat(id) {
  return pendingChatCreations.has(id);
}

/** The id to talk to the server with: a placeholder's real id once it
 *  exists (waiting for it if need be), else `id` itself. Rejects if the
 *  placeholder's creation failed. */
async function resolveChatId(id) {
  return pendingChatCreations.get(id) ?? id;
}

/** Show a new chat straight away and create it on the server in the
 *  background. Returns the placeholder's id. */
function startChatCreation(name, projectName, autoNameFrom) {
  const tmpId = `pending-${++pendingChatSeq}`;
  const now = new Date().toISOString();
  agents.push({
    id: tmpId,
    name: name ?? "new chat",
    projectName,
    worktreePath: "",
    branchName: null,
    state: "starting",
    createdAt: now,
    lastActivity: now,
    model: null,
    thinkingLevel: null,
    errorMessage: null,
    launchedBy: null,
    pending: true,
  });
  historyLoaded[tmpId] = true;
  const creation = createAgentQuick(name, projectName, autoNameFrom).then(
    (realId) => {
      swapPendingChat(tmpId, realId);
      return realId;
    },
    (err) => {
      forgetPendingChat(tmpId);
      throw err;
    },
  );
  pendingChatCreations.set(tmpId, creation);
  // Callers that care about failure await `creation` themselves.
  creation.catch(() => {});
  return tmpId;
}

/** The server created the chat: move what the placeholder showed (its
 *  pending messages, its selection) onto the real chat. */
function swapPendingChat(tmpId, realId) {
  pendingChatCreations.delete(tmpId);
  agents = agents.filter((a) => a.id !== tmpId);
  const moved = transcriptByAgent[tmpId];
  delete transcriptByAgent[tmpId];
  delete historyLoaded[tmpId];
  if (moved) {
    const current = transcriptByAgent[realId];
    transcriptByAgent[realId] = current
      ? { ...current, pending: [...(current.pending ?? []), ...(moved.pending ?? [])] }
      : moved;
  }
  // Nothing to fetch yet: the chat's history is empty until the message
  // that's about to be sent, and the turn's end refetches it anyway.
  if (historyLoaded[realId] === undefined) historyLoaded[realId] = true;
  if (pinBottomAgentId === tmpId) pinBottomAgentId = realId;
  if (selectedAgentId === tmpId) {
    // Not selectAgent(): that would reset the scroll and cursor of a chat
    // the user is already looking at.
    selectedAgentId = realId;
    writeAgentHash(realId);
    extensionUI.setSelectedAgent(realId);
    sidePanel.setSelectedAgent(realId);
    renderAgentList();
    renderAgentHeader();
    updateInputPlaceholder();
    renderMessages();
    void fetchStats(realId);
  } else {
    renderAgentList();
  }
}

/** Creation failed: take the placeholder away again. */
function forgetPendingChat(tmpId) {
  pendingChatCreations.delete(tmpId);
  agents = agents.filter((a) => a.id !== tmpId);
  delete transcriptByAgent[tmpId];
  delete historyLoaded[tmpId];
  if (selectedAgentId === tmpId) {
    selectedAgentId = null;
    writeAgentHash(null);
    extensionUI.setSelectedAgent(null);
    sidePanel.setSelectedAgent(null);
    renderAgentHeader();
    updateInputPlaceholder();
    renderMessages();
  }
  renderAgentList();
}

async function sendMessage() {
  const text = $input.value.trim();
  // Empty text is OK if we have images attached -- mirroring pi's TUI,
  // which lets you send an image-only message. Same for files.
  if (!text && pendingImages.length === 0 && pendingFiles.length === 0) return;

  // Files upload as soon as they're attached; wait for any still in
  // flight. A failed upload blocks the send (with the draft intact) rather
  // than silently dropping the file -- remove its pill to send without it.
  if (pendingFiles.some((f) => f.status === "uploading")) {
    $sendBtn.disabled = true;
    try {
      await Promise.allSettled(pendingFiles.map((f) => f.promise));
    } finally {
      $sendBtn.disabled = false;
    }
  }
  const failedUpload = pendingFiles.find((f) => f.status === "error");
  if (failedUpload) {
    alert(`Upload of ${failedUpload.name} failed: ${failedUpload.error}\nRemove it to send without it.`);
    return;
  }

  // Resolve target: explicit @name overrides sidebar selection.
  const mention = parseAtMention(text);
  let targetId;
  let body = text;
  /** Set when this send creates the chat it goes to. */
  let creating = false;
  if (mention) {
    body = mention.body;
    const existing = mention.name && agents.find((a) => a.name === mention.name);
    if (existing) {
      targetId = existing.id;
    } else {
      // Create a new agent in the currently-selected project — with the
      // given name, or (bare `@ `) one the model picks from the message.
      // That takes a few seconds, so show the chat now and create it in
      // the background (see startChatCreation).
      targetId = startChatCreation(mention.name, selectedProjectName, body);
      creating = true;
    }
  } else if (selectedAgentId) {
    targetId = selectedAgentId;
  } else {
    alert("No agent selected. Start your message with @name (or \"@ \" for an auto-named new chat) or click an agent in the sidebar.");
    return;
  }

  // Snapshot the attached images for this send. We clear pendingImages
  // before the await so a fast follow-up paste doesn't accidentally
  // double-attach (or get clobbered by the next render). The send
  // request still has the snapshot in flight; if it fails, the user
  // would need to re-paste.
  const imagesForThisSend = pendingImages.slice();
  pendingImages = [];
  // Uploaded files are referenced by path in the message text.
  const filesForThisSend = pendingFiles.slice();
  body = withAttachmentNote(
    body,
    filesForThisSend.map((f) => f.result),
  );
  pendingFiles = [];
  renderAttachmentStrip();

  // Show the message straight away, below the transcript, until the agent
  // takes it. Pi echoes every user turn back as a `message_end` event,
  // which the transcript reducer renders where it lands (that's also how
  // messages from `pru send` and from other tabs show up), dropping this
  // pending copy as it does. Mid-turn, that can be several steps later.
  transcriptByAgent[targetId] = addPendingMessage(stateFor(targetId), {
    content: body,
    ts: Date.now(),
    ...(imagesForThisSend.length > 0
      ? { images: imagesForThisSend.map((i) => ({ dataUrl: i.dataUrl, mimeType: i.mimeType })) }
      : {}),
  });
  // IMPORTANT: mark history as "loaded" so the upcoming selectAgent doesn't
  // call fetchHistory before the server has processed our POST. Otherwise
  // the empty server response would wipe this optimistic append; the next
  // `agent_state_change → idle` handler will refresh from canonical history
  // once the turn completes.
  historyLoaded[targetId] = true;
  $input.value = "";
  passageCursor.clear();
  closeMentionPopup();
  autoResize();
  // After sending, drop back to insert mode so the user is ready to type
  // the next message without an extra `i`. No-op when vim is disabled.
  vim.enterInsertMode();

  // Snapshot the send mode at the moment of send. The agent might transition
  // out of streaming between now and the fetch landing; we want the user's
  // intent honored regardless. Defaults to "steer" for an idle agent (the
  // server ignores `mode` when not streaming, but consistency is nice).
  const modeForThisSend = sendMode;

  // Sending to an archived chat pulls it back out of the archive — the
  // server does the same and broadcasts `agent_updated`, but we apply it
  // locally first so the sidebar doesn't keep hiding the chat we're about
  // to switch to (and the reply we're waiting for).
  const targetAgent = agents.find((a) => a.id === targetId);
  if (targetAgent?.archived) {
    targetAgent.archived = false;
    renderAgentList();
  }

  // Auto-focus the new agent so the chat view follows.
  if (targetId !== selectedAgentId) await selectAgent(targetId);
  else {
    // Show the message just sent, wherever the transcript was scrolled to.
    pinBottomAgentId = targetId;
    renderMessages();
  }

  // A chat still being created gets the message once it exists.
  if (isPendingChat(targetId)) {
    try {
      targetId = await resolveChatId(targetId);
    } catch (err) {
      // The placeholder (and the message shown in it) is gone. Give the
      // text and attachments back so nothing typed is lost — this one's
      // and any sent to the placeholder after it.
      const draft = $input.value.trim();
      $input.value = draft ? `${$input.value}\n\n${text}` : text;
      autoResize();
      pendingImages = [...pendingImages, ...imagesForThisSend];
      pendingFiles = [...pendingFiles, ...filesForThisSend];
      renderAttachmentStrip();
      if (creating) {
        alert(`Could not create ${mention?.name ? `@${mention.name}` : "a new chat"}: ${err.message}`);
      }
      return;
    }
  }

  try {
    const res = await fetch(`/api/agents/${targetId}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        message: body,
        mode: modeForThisSend,
        ...(imagesForThisSend.length > 0
          ? {
              images: imagesForThisSend.map((i) => ({
                data: i.data,
                mimeType: i.mimeType,
              })),
            }
          : {}),
      }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      console.error("send failed:", data.error || res.statusText);
      dropPending(targetId, [body]);
    }
  } catch (err) {
    console.error("send error:", err);
    dropPending(targetId, [body]);
  }
}

/** Take messages off the "sent, not yet taken" list at the bottom of an
 *  agent's transcript: they won't be reaching the agent. */
function dropPending(agentId, texts) {
  const prev = stateFor(agentId);
  const next = dropPendingMessages(prev, texts);
  if (next === prev) return;
  transcriptByAgent[agentId] = next;
  if (agentId === selectedAgentId) renderMessages();
}

async function stopAgent() {
  if (!selectedAgentId || isPendingChat(selectedAgentId)) return;
  await fetch(`/api/agents/${selectedAgentId}/stop`, { method: "POST" });
}

/** Cancel the selected agent's in-flight work without tearing its session
 *  down — the dashboard's Escape key, and the twin of Escape in pi's TUI.
 *
 *  The server drops any queued steering / follow-up messages as part of the
 *  abort and hands them back to us; we push them into the composer so the
 *  user can edit and resend, exactly like pi's TUI restores queued text to
 *  the editor. Resolves to true if something was actually in flight and got
 *  cancelled. */
async function interruptAgent() {
  if (!selectedAgentId || isPendingChat(selectedAgentId)) return false;
  const agentId = selectedAgentId;
  try {
    const res = await fetch(`/api/agents/${agentId}/interrupt`, { method: "POST" });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      // 409 == not running: nothing to interrupt, not worth shouting about.
      if (res.status !== 409) {
        console.error("interrupt failed:", data.error || res.statusText);
      }
      return false;
    }
    const result = await res.json();
    const dropped = [
      ...(result.cleared?.steering ?? []),
      ...(result.cleared?.followUp ?? []),
    ];
    dropPending(agentId, dropped);
    // Only restore into the composer if the user is still looking at the
    // agent we interrupted — otherwise we'd paste one chat's queue into
    // another chat's input box.
    if (dropped.length > 0 && selectedAgentId === agentId) {
      const existing = $input.value.trim();
      $input.value = [dropped.join("\n\n"), existing].filter(Boolean).join("\n\n");
      autoResize();
      $input.focus();
      // Land the user in insert mode so the restored text is immediately
      // editable (same courtesy sendMessage extends after a send). No-op
      // when vim mode is off.
      vim.enterInsertMode();
    }
    return Boolean(result.interrupted);
  } catch (err) {
    console.error("interrupt error:", err);
    return false;
  }
}

/** Roll the selected agent's chat back to just before an earlier message
 *  (POST /api/agents/:id/rollback) — the way out of a turn the provider
 *  refused. `beforeTs` is the `ts` of a transcript row: the chat goes back
 *  to before the last message that started a turn at or above that row.
 *  Without it, to before the last such message in the chat.
 *
 *  The rolled-back message's text is put back in the composer so it can be
 *  reworded and resent, as pi's `/tree` does. */
async function rollbackAgent(beforeTs) {
  if (!selectedAgentId || isPendingChat(selectedAgentId)) return false;
  const agentId = selectedAgentId;
  // Preview from what's on screen; the server picks the same message.
  const messages = stateFor(agentId).messages;
  let end = messages.length - 1;
  if (beforeTs !== undefined) {
    const at = messages.findLastIndex((m) => m.ts === beforeTs);
    if (at >= 0) end = at;
  }
  let target = null;
  for (let i = end; i >= 0; i--) {
    if (messages[i].role === "user") {
      target = messages[i];
      break;
    }
  }
  if (!target) {
    alert("Nothing to roll back to: no earlier message in this chat.");
    return false;
  }
  const preview = target.content.length > 200 ? `${target.content.slice(0, 200)}…` : target.content;
  const sender = target.from ? `message from agent ${target.from.name}` : target.watch ? "watch message" : "message";
  const ok = window.confirm(
    `Roll this chat back to before the ${sender}:\n\n"${preview}"\n\n` +
      "That message and everything after it leave the agent's context. " +
      "Files it changed and commands it ran are not undone." +
      (target.from || target.watch ? "" : " Your message goes back in the input box."),
  );
  if (!ok) return false;
  try {
    const res = await fetch(`/api/agents/${agentId}/rollback`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      // Anchor on the message the user just confirmed, not on "the latest".
      body: JSON.stringify({ beforeTs: target.ts }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      alert(`Failed to roll back: ${data.error || res.statusText}`);
      return false;
    }
    // Same guard as interrupt: don't paste one chat's text into another's box.
    if (typeof data.text === "string" && data.text && selectedAgentId === agentId) {
      const existing = $input.value.trim();
      $input.value = [data.text, existing].filter(Boolean).join("\n\n");
      autoResize();
      $input.focus();
      vim.enterInsertMode();
    }
    return true;
  } catch (err) {
    alert(`Failed to roll back: ${err}`);
    return false;
  }
}

/** Move the selected agent's running bash commands into the background
 *  (POST /api/agents/:id/bash). They keep running; the tool calls return
 *  with the output so far and the agent is messaged when they exit. */
async function backgroundAgentBash() {
  if (!selectedAgentId || isPendingChat(selectedAgentId)) return false;
  const agentId = selectedAgentId;
  try {
    const res = await fetch(`/api/agents/${agentId}/bash`, { method: "POST" });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      if (res.status !== 409) console.error("background failed:", data.error || res.statusText);
      return false;
    }
    const result = await res.json();
    return (result.detached ?? 0) > 0;
  } catch (err) {
    console.error("background error:", err);
    return false;
  }
}

/** Ask the server which bash commands an agent is running, for a chat
 *  opened mid-command. */
async function refreshRunningBash(agentId) {
  try {
    const res = await fetch(`/api/agents/${agentId}/bash`);
    if (!res.ok) return;
    const data = await res.json();
    runningBashByAgent[agentId] = new Set((data.running ?? []).map((c) => c.toolCallId));
    if (agentId === selectedAgentId) renderAgentHeader();
  } catch {
    // Best-effort: the pill just stays hidden until the next start event.
  }
}

/** True when the selected agent has something Escape could cancel. Used
 *  both for the header pill's visibility and for the key handler, so the
 *  two can't disagree about when Escape does something. */
function canInterruptSelected() {
  const agent = agents.find((a) => a.id === selectedAgentId);
  return agent?.state === "running";
}

/** Fork the currently-selected agent at HEAD (full session copy). The
 *  server creates a sibling agent with its own worktree + session and
 *  broadcasts `agent_created`; we then auto-select it so the UI follows.
 *  Optional `entryId` (passed by per-message fork buttons later) truncates
 *  the forked session at that user message. */
async function forkAgent(opts = {}) {
  if (!selectedAgentId || isPendingChat(selectedAgentId)) return;
  const parent = agents.find((a) => a.id === selectedAgentId);
  const defaultName = parent ? `${parent.name}-fork` : "fork";
  const name = window.prompt(`Name for the forked agent:`, defaultName);
  if (!name) return;
  try {
    const res = await fetch(`/api/agents/${selectedAgentId}/fork`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, ...(opts.entryId ? { entryId: opts.entryId } : {}) }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      alert(`Failed to fork: ${data.error || res.statusText}`);
      return;
    }
    const child = await res.json();
    rememberCreatedAgent(child);
    await selectAgent(child.id);
  } catch (err) {
    alert(`Failed to fork: ${err}`);
  }
}

/** Hand the selected agent's work to a fresh agent in the same worktree.
 *  The old chat gets archived (and stopped shortly after) server-side, so
 *  we follow the successor the way /fork follows the child. `briefing` is
 *  the successor's first message -- without one it sits idle waiting for
 *  the user. */
async function handoffAgent(briefing) {
  if (!selectedAgentId || isPendingChat(selectedAgentId)) return;
  try {
    const res = await fetch(`/api/agents/${selectedAgentId}/handoff`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(briefing ? { message: briefing } : {}),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      alert(`Failed to hand off: ${data.error || res.statusText}`);
      return;
    }
    const successor = await res.json();
    rememberCreatedAgent(successor);
    await selectAgent(successor.id);
  } catch (err) {
    alert(`Failed to hand off: ${err}`);
  }
}

async function resumeAgent() {
  if (!selectedAgentId || isPendingChat(selectedAgentId)) return;
  await fetch(`/api/agents/${selectedAgentId}/resume`, { method: "POST" });
}

async function deleteAgent(evt) {
  if (!selectedAgentId || isPendingChat(selectedAgentId)) return;
  const agent = agents.find((a) => a.id === selectedAgentId);
  const hard = !!(evt && evt.shiftKey);
  const suffix = hard ? "AND its worktree/session files on disk" : "(files on disk will be kept)";
  if (!window.confirm(`Delete agent "${agent?.name ?? selectedAgentId}" ${suffix}?`)) return;
  const qs = hard ? "?deleteWorktree=true&deleteSessions=true" : "";
  try {
    const res = await fetch(`/api/agents/${selectedAgentId}${qs}`, { method: "DELETE" });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      alert(data.error || "Failed to delete agent");
    }
  } catch (err) {
    alert("Failed to delete agent: " + err.message);
  }
}

async function deleteProject(name) {
  if (!window.confirm(`Remove project "${name}"?\nAgents in this project must be removed first.`)) return;
  try {
    const res = await fetch(`/api/projects/${encodeURIComponent(name)}`, { method: "DELETE" });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      alert(data.error || "Failed to remove project");
    }
  } catch (err) {
    alert(err.message);
  }
}

// --- new project modal ---

function openProjectModal() {
  $projModal.classList.remove("hidden");
  $projModalName.value = "";
  $projModalRepo.value = "";
  $projModalName.focus();
}
function closeProjectModal() {
  $projModal.classList.add("hidden");
}
// Re-entrancy guard: the modal's create button used to fire a fresh
// POST on every click, and a clone takes 1-30s with no visual feedback.
// Double-clicking would race two concurrent POSTs for the same name --
// whichever lost the race tripped the empty-dir check on a half-cloned
// target and surfaced as a cryptic error. We now disable the button +
// flip its label while a request is in flight; the server also rejects
// concurrent requests for the same name with a 409, but the UI side is
// what users notice.
let projectCreateInFlight = false;

async function createProject() {
  if (projectCreateInFlight) return;
  const name = $projModalName.value.trim();
  if (!name) return;
  const body = { name };
  const repo = $projModalRepo.value.trim();
  if (repo) body.repoUrl = repo;

  projectCreateInFlight = true;
  const originalLabel = $projModalCreate.textContent;
  $projModalCreate.textContent = repo ? "cloning\u2026" : "creating\u2026";
  $projModalCreate.disabled = true;
  $projModalCreate.classList.add("opacity-60", "cursor-not-allowed");
  $projModalName.disabled = true;
  $projModalRepo.disabled = true;

  try {
    const res = await fetch("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      alert(data.error || "Failed to create project");
      return;
    }
    closeProjectModal();
  } catch (err) {
    alert("Failed to create project: " + err.message);
  } finally {
    projectCreateInFlight = false;
    $projModalCreate.textContent = originalLabel;
    $projModalCreate.disabled = false;
    $projModalCreate.classList.remove("opacity-60", "cursor-not-allowed");
    $projModalName.disabled = false;
    $projModalRepo.disabled = false;
  }
}

// --- @mention autocomplete ---

let mentionIndex = 0;
let mentionMatches = [];

function mentionContextFromInput() {
  // The mention only applies at the very start of the input. If it's in the
  // middle of the message, treat it as literal text.
  const text = $input.value;
  const m = text.match(/^@([a-zA-Z0-9_-]*)$/);
  if (!m) return null;
  return { partial: m[1] };
}

function updateMentionPopup() {
  const ctx = mentionContextFromInput();
  if (!ctx) {
    closeMentionPopup();
    return;
  }
  const partial = ctx.partial.toLowerCase();
  // Filter existing agent names by prefix (also matching the current project's
  // agents first to surface the most likely targets).
  const matches = agents
    .filter((a) => a.name.toLowerCase().includes(partial))
    .sort((a, b) => {
      const aInSel = a.projectName === selectedProjectName ? 0 : 1;
      const bInSel = b.projectName === selectedProjectName ? 0 : 1;
      if (aInSel !== bInSel) return aInSel - bInSel;
      return a.name.localeCompare(b.name);
    })
    .slice(0, 8)
    .map((a) => ({ kind: "existing", name: a.name, project: a.projectName, state: a.state }));

  // If the user typed a non-empty partial that doesn't match any agent
  // exactly, offer to create a new one.
  const exactMatch = matches.some((m) => m.name === ctx.partial);
  if (ctx.partial && !exactMatch) {
    matches.unshift({ kind: "new", name: ctx.partial, project: selectedProjectName });
  }

  mentionMatches = matches;
  if (matches.length === 0) {
    closeMentionPopup();
    return;
  }
  if (mentionIndex >= matches.length) mentionIndex = 0;
  renderMentionPopup();
}

function renderMentionPopup() {
  if (mentionMatches.length === 0) {
    $mentionPopup.classList.add("hidden");
    return;
  }
  $mentionPopup.classList.remove("hidden");
  $mentionPopup.innerHTML = mentionMatches
    .map((m, i) => {
      const active = i === mentionIndex ? "bg-base16-300/60" : "";
      if (m.kind === "new") {
        return `<button class="w-full text-left px-3 py-2 flex items-center gap-2 hover:bg-base16-300/40 cursor-pointer ${active}" data-idx="${i}">
          <span class="text-base16-green text-xs">+</span>
          <span class="text-xs text-base16-700">create <span class="text-base16-orange">@${escHtml(m.name)}</span></span>
          <span class="text-[10px] text-base16-500 ml-auto">in ${escHtml(m.project)}</span>
        </button>`;
      }
      return `<button class="w-full text-left px-3 py-2 flex items-center gap-2 hover:bg-base16-300/40 cursor-pointer ${active}" data-idx="${i}">
        <span class="w-1.5 h-1.5 rounded-full flex-none ${statusColor(m.state)}"></span>
        <span class="text-xs text-base16-700"><span class="text-base16-orange">@</span>${escHtml(m.name)}</span>
        <span class="text-[10px] text-base16-500 ml-auto">${escHtml(m.project)}</span>
      </button>`;
    })
    .join("");
  $mentionPopup.querySelectorAll("[data-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      mentionIndex = Number(btn.dataset.idx);
      applyMentionSelection();
    });
  });
}

function applyMentionSelection() {
  const pick = mentionMatches[mentionIndex];
  if (!pick) return;
  $input.value = `@${pick.name} `;
  closeMentionPopup();
  $input.focus();
  // Put caret at end
  const len = $input.value.length;
  $input.setSelectionRange(len, len);
}

function closeMentionPopup() {
  $mentionPopup.classList.add("hidden");
  mentionMatches = [];
  mentionIndex = 0;
}

// --- slash command autocomplete -----------------------------------------
//
// Two-way overlap with `@mention`:
//   - The `^/` and `^@` regexes are disjoint, so only one popup is open
//     at a time — the input handler dispatches to whichever matches.
//   - The keydown handler handles popup nav (Up/Down/Enter/Tab/Esc) for
//     whichever popup is currently visible, identical UX in both.
//
// Three flavours of command:
//   - `client`  : pure UI action, no server roundtrip. Wraps an existing
//                 button or app.js function (fork, stop, theme, copy, …).
//   - `api`     : POSTs to a new pirouette endpoint that wraps a pi session
//                 method (compact, new). Optional args go in the body.
//   - `skill`   : passthrough — the literal text `/skill:<name> args` is
//                 sent to /api/agents/:id/message; pi's session.prompt()
//                 expands it server-side via _expandSkillCommand().
//
// Only `client` and `api` commands actually "dispatch" through this layer.
// Skill commands and unknown `/foo` input fall through to sendMessage(),
// which preserves pi's own command handling (extension commands, etc.).

let skillsManifest = []; // {name, description}[] populated by /api/skills
let skillsLoaded = false;

async function loadSkillsManifest() {
  try {
    const res = await fetch("/api/skills");
    if (!res.ok) throw new Error(`/api/skills: ${res.status}`);
    const data = await res.json();
    skillsManifest = Array.isArray(data.skills) ? data.skills : [];
    skillsLoaded = true;
  } catch (err) {
    console.error("failed to load skills manifest:", err);
    skillsManifest = [];
  }
}

// Extension-registered slash commands (e.g. /cas-fast, /cas-okta from
// pi-cas-provider). Empty when no agent is currently running on the
// server (commands are runner-scoped server-side; see
// AgentManager.getExtensionCommands). Refreshed on agent-list changes
// so newly-started extensions show up without a reload.
let commandsManifest = []; // {name, description}[] populated by /api/commands

async function loadCommandsManifest() {
  try {
    const res = await fetch("/api/commands");
    if (!res.ok) throw new Error(`/api/commands: ${res.status}`);
    const data = await res.json();
    commandsManifest = Array.isArray(data.commands) ? data.commands : [];
  } catch (err) {
    console.error("failed to load commands manifest:", err);
    commandsManifest = [];
  }
}

// Static command catalogue. `argLabel` shows in the popup as a hint about
// what comes after the command name (purely cosmetic; the dispatcher just
// passes everything after the first space through as `args`).
const SLASH_COMMANDS = [
  { name: "fork", description: "Fork this agent (copy session into a new agent)", kind: "client", takesArgs: false },
  { name: "rollback", description: "Roll the chat back to before your last message (e.g. after a blocked turn)", kind: "client", takesArgs: false },
  { name: "new", description: "Discard history and start a fresh session for this agent", kind: "api", endpoint: "new", takesArgs: false },
  { name: "compact", description: "Manually compact session context", argLabel: "[instructions]", kind: "api", endpoint: "compact", takesArgs: true },
  { name: "handoff", description: "Hand this agent's work to a fresh agent in the same worktree", argLabel: "[briefing]", kind: "client", takesArgs: true },
  { name: "rename", description: "Rename this chat (display name only)", argLabel: "[new name]", kind: "client", takesArgs: true },
  { name: "interrupt", description: "Interrupt the current turn, keep the session alive (Esc)", kind: "client", takesArgs: false },
  { name: "bg", description: "Move running bash commands into the background (they keep running)", kind: "client", takesArgs: false },
  { name: "stop", description: "Stop the running agent (disposes its session)", kind: "client", takesArgs: false },
  { name: "resume", description: "Resume a stopped agent", kind: "client", takesArgs: false },
  { name: "copy", description: "Copy last assistant message to clipboard", kind: "client", takesArgs: false },
  { name: "raw", description: "Toggle raw markdown view", kind: "client", takesArgs: false },
  { name: "keys", description: "List the keyboard shortcuts", kind: "client", takesArgs: false },
  { name: "doubleclick", description: "Show how fast you double-click, and how long a click waits before quoting", kind: "client", takesArgs: false },
  { name: "inputlog", description: "Put a log of recent pastes and edits in the message box (no text content)", kind: "client", takesArgs: false },
  { name: "outputs", description: "Show only each turn's final message (toggle)", kind: "client", takesArgs: false },
  { name: "model", description: "Open model picker", kind: "client", takesArgs: false },
  { name: "theme", description: "Open theme picker", kind: "client", takesArgs: false },
  { name: "notify", description: "Toggle browser notifications", kind: "client", takesArgs: false },
];

let slashIndex = 0;
let slashMatches = [];

/** Returns `{ partial }` if the input is a single token starting with `/`
 *  (no trailing space), otherwise null. Matches the same "start-of-input,
 *  no whitespace yet" semantics as the @mention popup, and so disjointly
 *  with it. */
function slashContextFromInput() {
  const text = $input.value;
  // `^/[^\s]*$` lets the popup track e.g. `/`, `/com`, `/skill:cach` — but
  // closes once a space appears ("the user is now typing args, not a
  // command name"). The same convention pi's TUI uses.
  const m = text.match(/^\/(\S*)$/);
  if (!m) return null;
  return { partial: m[1] };
}

/** Build the full list of slash entries (static + extension + skills)
 *  annotated with which kind they are; the popup renders this list
 *  directly.
 *
 *  Extension commands (`/cas-fast`, `/cas-okta`, etc.) are surfaced for
 *  autocomplete only — there's no client-side dispatch for them, the
 *  literal text falls through to sendMessage() and pi's command handler
 *  resolves it server-side. `takesArgs: true` is conservative (we don't
 *  know the arg shape of arbitrary extension commands), so the popup
 *  keeps showing while the user types past the command name. */
function allSlashEntries() {
  const entries = SLASH_COMMANDS.map((c) => ({ ...c }));
  for (const c of commandsManifest) {
    entries.push({
      name: c.name,
      description: c.description || "(extension command)",
      argLabel: "[args]",
      kind: "extension",
      takesArgs: true,
    });
  }
  for (const s of skillsManifest) {
    entries.push({
      name: `skill:${s.name}`,
      description: s.description || "(skill)",
      argLabel: "[args]",
      kind: "skill",
      takesArgs: true,
    });
  }
  return entries;
}

function updateSlashPopup() {
  const ctx = slashContextFromInput();
  if (!ctx) {
    closeSlashPopup();
    return;
  }
  const partial = ctx.partial.toLowerCase();
  // Substring match (matches @mention's policy). Surface command-name
  // matches before skill matches; otherwise alphabetical so the order is
  // stable across renders.
  const all = allSlashEntries();
  const matches = all
    .filter((e) => e.name.toLowerCase().includes(partial))
    .sort((a, b) => {
      // Static commands above skills (skills can be many; static ones are
      // the ones the user is most likely to want).
      if (a.kind === "skill" && b.kind !== "skill") return 1;
      if (a.kind !== "skill" && b.kind === "skill") return -1;
      return a.name.localeCompare(b.name);
    })
    .slice(0, 12);

  slashMatches = matches;
  if (matches.length === 0) {
    closeSlashPopup();
    return;
  }
  if (slashIndex >= matches.length) slashIndex = 0;
  renderSlashPopup();
}

function renderSlashPopup() {
  if (slashMatches.length === 0) {
    $slashPopup.classList.add("hidden");
    return;
  }
  $slashPopup.classList.remove("hidden");
  $slashPopup.innerHTML = slashMatches
    .map((e, i) => {
      const active = i === slashIndex ? "bg-base16-300/60" : "";
      // Color-code the kind glyph so you can scan: skill=cyan,
      // api=orange (server-side action), extension=magenta (registered
      // by a pi extension, dispatched server-side), client=green (UI).
      const glyph =
        e.kind === "skill"
          ? "◆"
          : e.kind === "api"
            ? "▸"
            : e.kind === "extension"
              ? "▪"
              : "•";
      const glyphColor =
        e.kind === "skill"
          ? "text-base16-cyan"
          : e.kind === "api"
            ? "text-base16-orange"
            : e.kind === "extension"
              ? "text-base16-magenta"
              : "text-base16-green";
      const argHint = e.argLabel ? ` <span class="text-base16-500">${escHtml(e.argLabel)}</span>` : "";
      return `<button class="w-full text-left px-3 py-2 flex items-baseline gap-2 hover:bg-base16-300/40 cursor-pointer ${active}" data-idx="${i}">
        <span class="text-xs ${glyphColor} flex-none">${glyph}</span>
        <span class="text-xs text-base16-700 font-mono whitespace-nowrap"><span class="text-base16-orange">/</span>${escHtml(e.name)}${argHint}</span>
        <span class="text-[10px] text-base16-500 ml-auto truncate" title="${escHtml(e.description ?? "")}">${escHtml(e.description ?? "")}</span>
      </button>`;
    })
    .join("");
  $slashPopup.querySelectorAll("[data-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      slashIndex = Number(btn.dataset.idx);
      applySlashSelection();
    });
  });
}

/** Apply the popup-highlighted slash entry.
 *
 *  `mode` controls what happens:
 *    - "dispatch" (Enter): immediately fire the command. Args come from the
 *      current input, after the command name. If the user just typed the
 *      command name (no args), we dispatch with empty args -- which is the
 *      right behaviour for /compact, /new, /skill:foo (skills happily run
 *      with no extra text). This matches "Enter = do the thing" intuition.
 *    - "complete" (Tab): fill the input with `/<name> ` (trailing space)
 *      and leave the popup closed, so the user can type args before hitting
 *      Enter. Bare-name commands (`takesArgs: false`) dispatch immediately
 *      under Tab too -- there's nothing to type. */
function applySlashSelection(mode = "dispatch") {
  const pick = slashMatches[slashIndex];
  if (!pick) return;
  // For Tab on a takesArgs command, fill name + space and leave popup
  // closed. No dispatch -- user wants to type args next.
  if (mode === "complete" && pick.takesArgs) {
    $input.value = `/${pick.name} `;
    closeSlashPopup();
    $input.focus();
    const len = $input.value.length;
    $input.setSelectionRange(len, len);
    autoResize();
    return;
  }
  // Otherwise dispatch. For skills, route through sendMessage so pi's
  // server-side expansion handles them. For api/client commands, route
  // through executeSlashCommand.
  //
  // Args = whatever's after the first space in the current input value,
  // OR empty if the user only typed the command name.
  const text = $input.value;
  const spaceIdx = text.indexOf(" ");
  const args = spaceIdx === -1 ? "" : text.slice(spaceIdx + 1).trim();
  closeSlashPopup();
  $input.value = "";
  autoResize();
  if (pick.kind === "skill" || pick.kind === "extension") {
    // Both skills and extension-registered commands resolve server-side:
    // skills via pi's _expandSkillCommand, extension commands via pi's
    // command-dispatch path (pi.registerCommand). Either way the client
    // just sends the literal `/name args` text and lets the server
    // route it. We share the codepath because the wire shape is
    // identical -- only the server-side handler differs.
    const body = args ? `/${pick.name} ${args}` : `/${pick.name}`;
    void (async () => {
      try {
        const agentId = await resolveChatId(selectedAgentId);
        await fetch(`/api/agents/${agentId}/message`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message: body, mode: sendMode }),
        });
      } catch (err) {
        console.error("skill dispatch failed:", err);
      }
    })();
    return;
  }
  void executeSlashCommand(pick.name, args);
}

function closeSlashPopup() {
  $slashPopup.classList.add("hidden");
  slashMatches = [];
  slashIndex = 0;
}

/** Find the literal text content of the most recent finalized assistant
 *  message in the currently-selected agent's transcript. Used by /copy. */
function lastAssistantText() {
  if (!selectedAgentId) return null;
  const state = transcriptByAgent[selectedAgentId];
  if (!state || !state.messages) return null;
  for (let i = state.messages.length - 1; i >= 0; i--) {
    const m = state.messages[i];
    if (m.role === "assistant" && typeof m.content === "string" && m.content.trim()) {
      return m.content;
    }
  }
  return null;
}

async function copyLastAssistant() {
  const text = lastAssistantText();
  if (!text) {
    alert("No assistant message to copy yet.");
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
  } catch (err) {
    // navigator.clipboard requires a secure context (https) and a
    // user-initiated event — both of which we have here, but fall back
    // to a textarea + execCommand on truly hostile browsers.
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
    } catch {
      alert("Copy failed: " + (err instanceof Error ? err.message : err));
    }
    ta.remove();
  }
}

/** Parse `/cmd args` (with `cmd` possibly containing `:`) and dispatch.
 *  Returns true if dispatched (and the caller should NOT fall through to
 *  sendMessage); false if the caller should treat the input as a regular
 *  message (skill commands, unknown commands).
 *
 *  The args portion is everything after the first space, with leading/
 *  trailing whitespace trimmed. */
async function tryDispatchSlash(text) {
  if (!text.startsWith("/")) return false;
  const spaceIdx = text.indexOf(" ");
  const name = spaceIdx === -1 ? text.slice(1) : text.slice(1, spaceIdx);
  const args = spaceIdx === -1 ? "" : text.slice(spaceIdx + 1).trim();

  // Skill passthrough: pi expands it server-side. Don't dispatch — let
  // sendMessage() ship the literal text to /api/agents/:id/message.
  if (name.startsWith("skill:")) return false;

  const cmd = SLASH_COMMANDS.find((c) => c.name === name);
  if (!cmd) return false; // unknown — let sendMessage handle it (pi may know)

  // Empty the composer BEFORE running the command, for the same reason
  // applySlashSelection() does: a dispatched command is the whole user
  // action, so its text has already been consumed. Doing it first (rather
  // than after the await) matters for the commands that block this frame
  // on a modal — `/rename` sits inside window.prompt() until the user
  // answers, and `/model` hands the page to a picker — where clearing
  // afterwards would leave the command text sitting in the box for as
  // long as the modal is up, and forever if the user then switches chats.
  //
  // Only restore it if the command turns out to be unhandled, so the
  // caller's sendMessage() fallback still has something to send.
  const typed = $input.value;
  $input.value = "";
  closeSlashPopup();
  autoResize();
  const dispatched = await executeSlashCommand(name, args);
  if (!dispatched) {
    $input.value = typed;
    autoResize();
  }
  return dispatched;
}

async function executeSlashCommand(name, args) {
  const cmd = SLASH_COMMANDS.find((c) => c.name === name);
  if (!cmd) return false;

  if (cmd.kind === "client") {
    switch (name) {
      case "fork":
        await forkAgent();
        break;
      case "handoff":
        await handoffAgent(args);
        break;
      case "rollback":
        await rollbackAgent();
        break;
      case "rename":
        if (!selectedAgentId) {
          alert("/rename requires a selected agent.");
          break;
        }
        await promptRenameAgent(selectedAgentId, args || undefined);
        break;
      case "interrupt":
        await interruptAgent();
        break;
      case "bg":
        await backgroundAgentBash();
        break;
      case "stop":
        await stopAgent();
        break;
      case "resume":
        await resumeAgent();
        break;
      case "copy":
        await copyLastAssistant();
        break;
      case "raw":
        $rawBtn.click();
        break;
      case "inputlog":
        insertInputLog();
        break;
      case "keys":
        alert(SHORTCUT_HELP);
        break;
      case "doubleclick":
        alert(quoteReply.timing.describe());
        break;
      case "outputs":
        toggleOutputsOnly();
        break;
      case "model":
        openModelPicker();
        break;
      case "theme":
        openThemePicker();
        break;
      case "notify":
        await toggleNotifications();
        break;
      default:
        return false;
    }
    return true;
  }

  if (cmd.kind === "api") {
    if (!selectedAgentId) {
      alert(`/${name} requires a selected agent.`);
      return true;
    }
    const body = cmd.takesArgs && args
      ? JSON.stringify({ instructions: args })
      : "{}";
    try {
      const res = await fetch(`/api/agents/${await resolveChatId(selectedAgentId)}/${cmd.endpoint}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        alert(`/${name} failed: ${data.error || res.statusText}`);
      }
    } catch (err) {
      alert(`/${name} failed: ${err}`);
    }
    return true;
  }

  return false;
}

// --- misc ---

// --- theme picker (ported from neevparikh.github.io) ----------------------
// localStorage keys:
//   pirouette-theme-light  → slug to use when resolved mode is "light"
//   pirouette-theme-dark   → slug to use when resolved mode is "dark"
//   pirouette-theme-mode   → "system" | "light" | "dark"
// When mode is "system", we follow `prefers-color-scheme`.

const DEFAULT_LIGHT = "base24-softstack-light";
const DEFAULT_DARK = "base24-softstack-dark";

/** @type {Array<{slug: string, name: string, variant: "light"|"dark", system: string}>} */
let themeManifest = [];

function savedTheme(variant) {
  return localStorage.getItem(`pirouette-theme-${variant}`) ||
    (variant === "light" ? DEFAULT_LIGHT : DEFAULT_DARK);
}

function savedMode() {
  return localStorage.getItem("pirouette-theme-mode") || "system";
}

function resolveMode() {
  const m = savedMode();
  if (m === "system") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return m;
}

/** Switch the active theme class on <html>, removing any prior base16/base24 class. */
function applyActiveTheme() {
  const html = document.documentElement;
  const resolved = resolveMode();
  const targetSlug = resolved === "dark" ? savedTheme("dark") : savedTheme("light");
  // Remove any previous theme class (base16-* or base24-*).
  for (const cls of [...html.classList]) {
    if (cls.startsWith("base16-") || cls.startsWith("base24-")) {
      html.classList.remove(cls);
    }
  }
  html.classList.add(targetSlug);
}

/** Find the current theme class so we can highlight it in the picker. */
function currentThemeSlug() {
  for (const cls of document.documentElement.classList) {
    if (cls.startsWith("base16-") || cls.startsWith("base24-")) return cls;
  }
  return null;
}

function renderThemeList(filter = "") {
  const q = filter.toLowerCase().trim();
  const current = currentThemeSlug();
  const matches = q
    ? themeManifest.filter((t) => t.name.toLowerCase().includes(q))
    : themeManifest;
  $themeList.innerHTML = matches
    .map((t) => {
      const isActive = t.slug === current;
      return `
        <button
          class="theme-option w-full px-3 py-1.5 text-left text-xs lowercase hover:bg-base16-200 text-base16-600 flex justify-between items-center cursor-pointer ${isActive ? "bg-base16-200/70" : ""}"
          data-slug="${t.slug}"
          data-variant="${t.variant}"
        >
          <span class="mr-2 truncate">${escHtml(t.name)}</span>
          <span class="text-xs text-base16-500/70 flex-none">${t.variant}</span>
        </button>
      `;
    })
    .join("");
  $themeList.querySelectorAll(".theme-option").forEach((el) => {
    el.addEventListener("click", () => {
      const { slug, variant } = el.dataset;
      // Persist: remember this slug as the preferred variant, and pin the
      // current mode to that variant so the chosen theme actually shows.
      localStorage.setItem(`pirouette-theme-${variant}`, slug);
      localStorage.setItem("pirouette-theme-mode", variant);
      applyActiveTheme();
      closeThemePicker();
    });
  });
}

function openThemePicker() {
  $themePicker.classList.remove("hidden");
  renderThemeList($themeSearch.value);
  $themeSearch.focus();
}
function closeThemePicker() {
  $themePicker.classList.add("hidden");
  $themeSearch.value = "";
}

async function loadThemeManifest() {
  try {
    const res = await fetch("themes.json");
    if (!res.ok) throw new Error(`themes.json: ${res.status}`);
    themeManifest = await res.json();
  } catch (err) {
    console.error("failed to load theme manifest:", err);
    themeManifest = [];
  }
}

// Respond to OS appearance changes when the user is on "system" mode.
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  if (savedMode() === "system") applyActiveTheme();
});

function autoResize() {
  $input.style.height = "auto";
  $input.style.height = Math.min($input.scrollHeight, 120) + "px";
}

// --- events ---

$sendBtn.addEventListener("click", sendMessage);
$sendModeBtn.addEventListener("click", toggleSendMode);
$input.addEventListener("keydown", (e) => {
  // @mention popup wins if open (and disjoint from slash by construction).
  if ($mentionPopup.classList.contains("hidden") === false && mentionMatches.length > 0) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      mentionIndex = (mentionIndex + 1) % mentionMatches.length;
      renderMentionPopup();
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      mentionIndex = (mentionIndex - 1 + mentionMatches.length) % mentionMatches.length;
      renderMentionPopup();
      return;
    }
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
      e.preventDefault();
      applyMentionSelection();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      closeMentionPopup();
      return;
    }
  }
  // Slash popup nav. Same UX as the mention popup.
  if ($slashPopup.classList.contains("hidden") === false && slashMatches.length > 0) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      slashIndex = (slashIndex + 1) % slashMatches.length;
      renderSlashPopup();
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      slashIndex = (slashIndex - 1 + slashMatches.length) % slashMatches.length;
      renderSlashPopup();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      applySlashSelection("complete");
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      applySlashSelection("dispatch");
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      closeSlashPopup();
      return;
    }
  }
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    // Try slash dispatch first; on a hit, that's the whole user action and
    // we suppress sendMessage. On a miss (skill command, unknown command,
    // or non-slash input), fall through to sendMessage which handles
    // @mention parsing and pi's own /skill: expansion server-side.
    const text = $input.value.trim();
    void (async () => {
      const dispatched = await tryDispatchSlash(text);
      if (!dispatched) sendMessage();
    })();
  }
});
$input.addEventListener("input", () => {
  autoResize();
  // Disjoint regexes: at most one of these will open. Both safely close
  // when the input no longer matches their respective trigger.
  updateMentionPopup();
  updateSlashPopup();
});

// --- attachments: paste, drag-and-drop, and the "attach" picker ---
//
// Images: same UX as pi's TUI (Ctrl+V on a clipboard image) -- the bytes
// are base64-encoded and shown as a preview pill under the input. On send,
// they travel with the message body to POST /api/agents/:id/message and
// the server forwards them into pi's session.prompt({images}) so the model
// sees them as part of the user message.
//
// Files (anything that isn't a small PNG/JPEG/WebP/GIF): uploaded straight
// away to POST /api/uploads, which saves them under the host's data dir.
// On send, their paths are appended to the message text (see
// withAttachmentNote) so the agent can read them with its tools.
//
// Both lists are cleared on send (in sendMessage()). A failed upload stays
// in the strip, marked, until removed.

/** @type {{ dataUrl: string, mimeType: string, data: string }[]} */
let pendingImages = [];
/** @type {{ name: string, size: number, status: "uploading" | "done" | "error",
 *    promise: Promise<void>, result?: { path: string, name: string, size: number },
 *    error?: string }[]} */
let pendingFiles = [];

const ATTACHMENT_PILL =
  "relative inline-flex items-center bg-base16-200 border border-base16-300 rounded-lg p-1 pr-2 gap-2";

function renderAttachmentStrip() {
  if (pendingImages.length === 0 && pendingFiles.length === 0) {
    $attachmentStrip.classList.add("hidden");
    $attachmentStrip.innerHTML = "";
    return;
  }
  $attachmentStrip.classList.remove("hidden");
  let html = "";
  for (let i = 0; i < pendingImages.length; i++) {
    const img = pendingImages[i];
    html += `
      <div class="${ATTACHMENT_PILL}">
        <img src="${img.dataUrl}" class="h-12 w-12 object-cover rounded" alt="attached ${escHtml(img.mimeType)}" />
        <span class="text-[10px] text-base16-500 font-mono">${escHtml(img.mimeType.replace("image/", ""))}</span>
        <button class="text-base16-500 hover:text-base16-red text-xs cursor-pointer px-1" data-remove-image="${i}" aria-label="remove attachment">×</button>
      </div>`;
  }
  for (let i = 0; i < pendingFiles.length; i++) {
    const f = pendingFiles[i];
    const status =
      f.status === "uploading"
        ? `<span class="text-base16-500">uploading…</span>`
        : f.status === "error"
          ? `<span class="text-base16-red" title="${escHtml(f.error ?? "")}">failed</span>`
          : `<span class="text-base16-500">${escHtml(formatBytes(f.size))}</span>`;
    html += `
      <div class="${ATTACHMENT_PILL} h-14 pl-2" title="${escHtml(f.result?.path ?? f.name)}">
        <span class="text-xs text-base16-600 font-mono max-w-[16rem] truncate">${escHtml(f.name)}</span>
        <span class="text-[10px]">${status}</span>
        <button class="text-base16-500 hover:text-base16-red text-xs cursor-pointer px-1" data-remove-file="${i}" aria-label="remove attachment">×</button>
      </div>`;
  }
  $attachmentStrip.innerHTML = html;
}

$attachmentStrip.addEventListener("click", (e) => {
  const imgBtn = e.target.closest("[data-remove-image]");
  if (imgBtn) {
    const idx = Number(imgBtn.getAttribute("data-remove-image"));
    if (Number.isInteger(idx) && idx >= 0 && idx < pendingImages.length) {
      pendingImages.splice(idx, 1);
      renderAttachmentStrip();
    }
    return;
  }
  const fileBtn = e.target.closest("[data-remove-file]");
  if (fileBtn) {
    const idx = Number(fileBtn.getAttribute("data-remove-file"));
    if (Number.isInteger(idx) && idx >= 0 && idx < pendingFiles.length) {
      // An in-flight upload still completes server-side; the file just
      // isn't referenced by the message.
      pendingFiles.splice(idx, 1);
      renderAttachmentStrip();
    }
  }
});

function attachImage(blob) {
  // FileReader is async; the strip updates as each load resolves so the
  // previews appear in order.
  const reader = new FileReader();
  reader.onload = () => {
    const dataUrl = reader.result;
    if (typeof dataUrl !== "string") return;
    // Strip the `data:<mime>;base64,` prefix; pi's ImageContent wants raw base64.
    const commaIdx = dataUrl.indexOf(",");
    const data = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
    pendingImages.push({ dataUrl, mimeType: blob.type, data });
    renderAttachmentStrip();
  };
  reader.readAsDataURL(blob);
}

function attachUpload(file) {
  const entry = { name: file.name || "pasted-file", size: file.size, status: "uploading" };
  if (file.size > MAX_UPLOAD_BYTES) {
    entry.status = "error";
    entry.error = `too large (max ${formatBytes(MAX_UPLOAD_BYTES)})`;
    entry.promise = Promise.resolve();
  } else {
    entry.promise = uploadFile(file).then(
      (result) => {
        entry.status = "done";
        entry.result = result;
        renderAttachmentStrip();
      },
      (err) => {
        entry.status = "error";
        entry.error = err instanceof Error ? err.message : String(err);
        renderAttachmentStrip();
      },
    );
  }
  pendingFiles.push(entry);
  renderAttachmentStrip();
}

/** Attach files from a paste, drop or the picker. */
function attachFiles(files) {
  for (const file of files) {
    if (attachmentKind(file) === "image") attachImage(file);
    else attachUpload(file);
  }
}

$input.addEventListener("paste", (e) => {
  // Pull file items out of the clipboard payload; with none, it's text.
  const items = e.clipboardData?.items;
  if (!items) return;
  const files = [];
  for (const item of items) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  if (files.length === 0) {
    pasteText(e);
    return;
  }
  // Block default paste so the file's name/junk text doesn't end up in
  // the textarea alongside the attachment pill.
  e.preventDefault();
  attachFiles(files);
});

/** Numbers the files made from images embedded in pasted text, so two
 *  pastes into one message don't both produce `pasted-image-1.png`. */
let embeddedImageCount = 0;

/** Insert pasted text ourselves, from the text this event carries.
 *
 *  Leaving it to the browser is not reliable. Chrome reads the clipboard
 *  once for the `paste` event and again to do the insertion, and when the
 *  clipboard is rewritten in between, the second read comes back empty: the
 *  event has the text, `beforeinput` fires with no data, and nothing is
 *  inserted. Tools that paste for you (dictation, clipboard managers) set
 *  the clipboard and send the keystroke back to back, so they hit this.
 *
 *  Text with base64 images in it (Markdown copied from Google Docs) goes in
 *  with a file name in place of each image; the images themselves are
 *  uploaded as files, so the agent can open one if it needs to. They aren't
 *  sent inline: a pasted document's images are usually incidental. */
function pasteText(e) {
  const pasted = e.clipboardData?.getData("text/plain") ?? "";
  // Nothing we can insert, a paste something else already claimed, or a
  // box that isn't taking input: leave it alone.
  if (!pasted || e.defaultPrevented || $input.readOnly || $input.disabled) return;
  // The browser's own paste turns Windows and old-Mac line endings into
  // newlines; inserting by hand has to as well.
  const { text, files } = extractEmbeddedImages(pasted.replace(/\r\n?/g, "\n"), embeddedImageCount + 1);
  e.preventDefault();
  embeddedImageCount += files.length;
  // execCommand keeps the paste on the textarea's undo stack.
  if (!document.execCommand?.("insertText", false, text)) {
    $input.setRangeText(text, $input.selectionStart, $input.selectionEnd, "end");
    $input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  for (const file of files) attachUpload(file);
}

$attachBtn.addEventListener("click", () => $attachInput.click());
$attachInput.addEventListener("change", () => {
  if ($attachInput.files) attachFiles([...$attachInput.files]);
  // Reset so picking the same file again still fires `change`.
  $attachInput.value = "";
  $input.focus();
});

// Drag-and-drop onto the input bar. Only react to drags carrying files, so
// dragging text around the textarea keeps working normally.
function dragHasFiles(e) {
  return [...(e.dataTransfer?.types ?? [])].includes("Files");
}
$inputBar.addEventListener("dragover", (e) => {
  if (!dragHasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
  $inputBar.classList.add("bg-base16-200");
});
$inputBar.addEventListener("dragleave", (e) => {
  if (e.relatedTarget && $inputBar.contains(e.relatedTarget)) return;
  $inputBar.classList.remove("bg-base16-200");
});
$inputBar.addEventListener("drop", (e) => {
  $inputBar.classList.remove("bg-base16-200");
  if (!dragHasFiles(e)) return;
  e.preventDefault();
  attachFiles([...(e.dataTransfer?.files ?? [])]);
  $input.focus();
});

$input.addEventListener("blur", () => {
  // Delay so a click inside either popup can fire first.
  setTimeout(() => {
    closeMentionPopup();
    closeSlashPopup();
  }, 150);
});
$newProjectBtn.addEventListener("click", openProjectModal);
initHostCommands();

// "show archived" toggle in the sidebar. Flips visibility of archived
// chats and persists the preference. The button label reflects state.
const $showArchivedBtn = document.getElementById("show-archived-btn");
function applyShowArchivedStyle() {
  if (!$showArchivedBtn) return;
  $showArchivedBtn.textContent = showArchived ? "hide archived" : "show archived";
  $showArchivedBtn.classList.toggle("bg-base16-blue/20", showArchived);
  $showArchivedBtn.classList.toggle("text-base16-blue", showArchived);
}
if ($showArchivedBtn) {
  applyShowArchivedStyle();
  $showArchivedBtn.addEventListener("click", () => {
    showArchived = !showArchived;
    localStorage.setItem("pirouette-show-archived", showArchived ? "1" : "0");
    applyShowArchivedStyle();
    renderAgentList();
  });
}

$projModalCancel.addEventListener("click", closeProjectModal);
$projModalCreate.addEventListener("click", createProject);
$projModal.addEventListener("click", (e) => {
  if (e.target === $projModal) closeProjectModal();
});
$projModalName.addEventListener("keydown", (e) => {
  if (e.key === "Enter") createProject();
});
$themeBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  if ($themePicker.classList.contains("hidden")) openThemePicker();
  else closeThemePicker();
});
document.addEventListener("click", (e) => {
  if (!$themePicker.contains(e.target) && e.target !== $themeBtn) closeThemePicker();
});
$themeSearch.addEventListener("input", () => renderThemeList($themeSearch.value));
$themeReset.addEventListener("click", () => {
  // Reset to "follow the OS". Keeps the saved preferred light/dark slugs.
  localStorage.setItem("pirouette-theme-mode", "system");
  applyActiveTheme();
  closeThemePicker();
});
if ($interruptBtn) $interruptBtn.addEventListener("click", () => void interruptAgent());
if ($backgroundBtn) $backgroundBtn.addEventListener("click", () => void backgroundAgentBash());
$stopBtn.addEventListener("click", stopAgent);
$resumeBtn.addEventListener("click", resumeAgent);
$deleteBtn.addEventListener("click", deleteAgent);
$forkBtn.addEventListener("click", forkAgent);
// The header title doubles as a rename affordance (keyboard-reachable:
// it's role=button tabindex=0, so Enter/Space fire it too).
if ($agentTitle) {
  $agentTitle.addEventListener("click", () => {
    if (selectedAgentId) void promptRenameAgent(selectedAgentId);
  });
  $agentTitle.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    if (selectedAgentId) void promptRenameAgent(selectedAgentId);
  });
}

// Global raw-view toggle — flips `rawView`, persists, re-renders so every
// assistant bubble in the current transcript updates. The button's style
// reflects the active/inactive state for discoverability.
function applyRawBtnStyle() {
  const active = "bg-base16-blue/25 text-base16-blue";
  const inactive = "bg-base16-300/40 text-base16-500 hover:bg-base16-300/70";
  $rawBtn.className = `text-xs px-2 py-1 rounded cursor-pointer ${rawView ? active : inactive}`;
  $rawBtn.title = rawView
    ? "Showing raw markdown source — click to render"
    : "Toggle raw markdown view (applies to all assistant messages)";
}
$rawBtn.addEventListener("click", () => {
  rawView = !rawView;
  localStorage.setItem("pirouette-raw-view", rawView ? "1" : "0");
  applyRawBtnStyle();
  renderMessages();
});
applyRawBtnStyle();

// Transcript view picker: choose which kinds of row the transcript shows.
// Hidden rows fold into one clickable line per run (see transcript.js).
const VIEW_LABELS = {
  thinking: "thinking",
  tools: "tool calls",
  interim: "interim messages",
};

function outputsOnly() {
  return VIEW_KINDS.every((k) => !transcriptView[k]);
}

function renderViewPicker() {
  const row = (attr, checked, label) => `
      <button type="button" role="menuitemcheckbox" aria-checked="${checked}"
        class="w-full text-left px-3 py-1.5 text-sm cursor-pointer hover:bg-base16-200 ${checked ? "text-base16-700" : "text-base16-500"}"
        ${attr}><span class="text-base16-green mr-1">${checked ? "✓" : " "}</span>${label}</button>`;
  $viewPicker.innerHTML =
    row("data-view-outputs", outputsOnly(), "final outputs only") +
    '<div class="border-t border-base16-300 px-3 pt-1.5 text-[10px] uppercase tracking-wide text-base16-500">show</div>' +
    VIEW_KINDS.map((k) => row(`data-view-kind="${k}"`, transcriptView[k], VIEW_LABELS[k])).join("");
}

function applyViewBtnStyle() {
  const hiding = hidesAnything(transcriptView);
  const active = "bg-base16-blue/25 text-base16-blue";
  const inactive = "bg-base16-300/40 text-base16-500 hover:bg-base16-300/70";
  $viewBtn.className = `text-xs px-2 py-1 rounded cursor-pointer whitespace-nowrap ${hiding ? active : inactive}`;
  $viewBtn.title = hiding
    ? `Hiding ${VIEW_KINDS.filter((k) => !transcriptView[k]).map((k) => VIEW_LABELS[k]).join(", ")} — click to change`
    : "Choose what the transcript shows";
}

function setTranscriptView(next) {
  Object.assign(transcriptView, next);
  localStorage.setItem(
    "pirouette-view-hidden",
    JSON.stringify(VIEW_KINDS.filter((k) => !transcriptView[k])),
  );
  applyViewBtnStyle();
  if (!$viewPicker.classList.contains("hidden")) renderViewPicker();
  renderMessages();
}

function toggleOutputsOnly() {
  const show = outputsOnly();
  setTranscriptView({ thinking: show, tools: show, interim: show });
}

$viewBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  if ($viewPicker.classList.toggle("hidden")) return;
  renderViewPicker();
});
$viewPicker.addEventListener("click", (e) => {
  // Re-rendering detaches the clicked row; keep the picker open regardless.
  e.stopPropagation();
  const target = e.target.closest("button");
  if (!target) return;
  const kind = target.getAttribute("data-view-kind");
  if (kind) setTranscriptView({ [kind]: !transcriptView[kind] });
  else if (target.hasAttribute("data-view-outputs")) toggleOutputsOnly();
});
document.addEventListener("click", (e) => {
  if (!$viewPicker.classList.contains("hidden") && e.target !== $viewBtn) {
    $viewPicker.classList.add("hidden");
  }
});
applyViewBtnStyle();

// Delegated click handler for message/thinking/tool preview controls.
// Attached once so we don't re-bind after every reconciliation pass. Walks up from
// the click target to the first element carrying `data-toggle` since the
// toggle attribute lives on a sub-row, not the message wrapper.
// A deliberate scroll gesture in the transcript beats the open-at-bottom
// pin: if the user is already reading history while the fetch is still in
// flight, don't yank them back down when it lands. Gestures rather than
// the `scroll` event, which also fires for our own programmatic jumps.
//
// Upward gestures also stop the auto-follow immediately (see
// stopFollowingBottom); the `scroll` handler then re-attaches once the
// user scrolls back down to the bottom.
$messages.addEventListener("wheel", (e) => {
  if (e.deltaY < 0) stopFollowingBottom();
  else {
    pinBottomAgentId = null;
    userScrollSeq += 1;
  }
}, { passive: true });
let touchLastY = null;
$messages.addEventListener("touchstart", (e) => {
  touchLastY = e.touches[0]?.clientY ?? null;
}, { passive: true });
$messages.addEventListener("touchmove", (e) => {
  const y = e.touches[0]?.clientY ?? null;
  // Finger moving down the screen scrolls the content up.
  if (y != null && touchLastY != null && y > touchLastY) stopFollowingBottom();
  else {
    pinBottomAgentId = null;
    userScrollSeq += 1;
  }
  touchLastY = y;
}, { passive: true });
document.addEventListener("keydown", (e) => {
  if (!["PageUp", "ArrowUp", "Home"].includes(e.key)) return;
  // Only when the key would scroll the transcript, not move a caret.
  const t = /** @type {HTMLElement | null} */ (e.target);
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
  if (t && t !== document.body && !$messages.contains(t)) return;
  stopFollowingBottom();
});
$messages.addEventListener("scroll", () => {
  isFollowingBottom();
  // Nearly at the top of a windowed chat: render the next page above,
  // keeping the rows in view where they are.
  if ($messages.scrollTop < 600 && (windowStartByAgent[selectedAgentId] ?? 0) > 0) {
    showOlderMessages(TRANSCRIPT_WINDOW);
  }
}, { passive: true });

/** Render up to `count` more messages above the current window (all of
 *  them for Infinity) without moving what's on screen. */
function showOlderMessages(count) {
  const start = windowStartByAgent[selectedAgentId] ?? 0;
  if (!selectedAgentId || start <= 0) return;
  const anchor = $messages.querySelector(`[data-msg-key="${OLDER_KEY}"]`)?.nextElementSibling;
  const before = anchor?.getBoundingClientRect().top;
  let next = Number.isFinite(count) ? Math.max(0, start - count) : 0;
  if (next < 20) next = 0;
  windowStartByAgent[selectedAgentId] = next;
  renderMessages();
  if (anchor && before !== undefined && anchor.isConnected) {
    const delta = anchor.getBoundingClientRect().top - before;
    if (delta) {
      $messages.scrollTop += delta;
      lastScrollTop = $messages.scrollTop;
      lastScrollHeight = $messages.scrollHeight;
      lastClientHeight = $messages.clientHeight;
    }
  }
}

$messages.addEventListener("click", (e) => {
  // "from agent <name>" on a message another agent sent: open that chat.
  // Skipped if the sender has since been removed.
  if (e.target.closest("[data-load-older]")) {
    showOlderMessages(Infinity);
    return;
  }
  const rollback = e.target.closest("[data-rollback-ts]");
  if (rollback && $messages.contains(rollback)) {
    const ts = Number(rollback.getAttribute("data-rollback-ts"));
    if (Number.isFinite(ts)) void rollbackAgent(ts);
    return;
  }
  const sender = e.target.closest("[data-open-agent]");
  if (sender && $messages.contains(sender)) {
    const id = sender.getAttribute("data-open-agent");
    if (id && agents.some((a) => a.id === id)) selectAgent(id);
    return;
  }
  const target = e.target.closest("[data-toggle]");
  if (!target || !$messages.contains(target)) return;
  const key = target.getAttribute("data-toggle");
  if (!key) return;
  const expanded = expandedItemsFor();
  if (expanded.has(key)) expanded.delete(key);
  else expanded.add(key);
  renderMessages();
  // Reconciliation replaces the row. Keep keyboard focus on the new button
  // so Enter/Space can collapse it again without tabbing through the page.
  for (const button of $messages.querySelectorAll("button[data-toggle]")) {
    if (button.getAttribute("data-toggle") === key) {
      button.focus({ preventScroll: true });
      break;
    }
  }
});

// Load the theme manifest in the background — the picker is populated
// lazily when it opens, but we kick off the fetch now to warm the cache.
loadThemeManifest();

// Same for the skills manifest, which feeds the slash-command popup's
// `/skill:<name>` entries. Cheap; one tiny GET on connect.
void loadSkillsManifest();

// Extension-registered slash commands (e.g. /cas-fast). Cheap; one tiny
// GET on connect. The server may return an empty list if no agent is
// running at this moment -- the agent_state_change handler re-fetches
// when one comes up, so the popup self-heals.
void loadCommandsManifest();

// A hash edited by hand, or a pasted `#agent=<id>` link, switches chats.
window.addEventListener("hashchange", () => {
  const id = agentIdFromHash();
  if (!id || id === selectedAgentId) return;
  if (agents.some((a) => a.id === id)) void selectAgent(id);
  else pendingHashAgentId = id;
});

// --- init ---

updateInputPlaceholder();
connectWs();
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") reconnectNow();
});
window.addEventListener("online", reconnectNow);
