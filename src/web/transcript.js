// Transcript rendering and event-reduction logic.
// Pure ES module — no DOM access. Import from both browser (app.js) and tests.

import {
  describeToolCall,
  describeToolResult,
  escHtml,
  hidesToolResultBody,
  parseToolArgs,
  relTime,
  shortenPath,
} from "./render.js";
import { renderMessageMarkdown } from "./message-markdown.js";
import { renderMessagePreview } from "./message-preview.js";
import { isHistoryImageUrl, isRasterDataUrl } from "./content-policy.js";
import { highlightToolCode, renderToolBody, toolLanguageFromPath, toolResultLanguage } from "./tool-content.js";
import { agentSendSucceeded, agentSendsForCall, briefFilesWritten } from "./agent-send.js";

/**
 * @typedef {Object} ChatMessage
 * @property {"user"|"assistant"|"thinking"|"tool"|"tool_result"|"system"} role
 * @property {string} content
 * @property {number} ts
 * @property {string} [toolName]
 * @property {string} [toolCallId]
 * @property {Record<string, unknown>} [args]
 * @property {boolean} [isError]
 * @property {boolean} [streaming]
 * @property {"running"|"completed"|"failed"|"unknown"} [toolStatus]
 * @property {{ id: string, name: string }} [from]
 *           On a user row: another agent sent it, not the user.
 * @property {boolean} [blocked]
 *           On a system error row: the provider refused the turn.
 */

/**
 * @typedef {Object} TranscriptState
 * @property {ChatMessage[]} messages     Finalized messages (user / tool / assistant).
 * @property {string} streamingText       In-flight assistant text (if any).
 * @property {string} streamingThinking   In-flight assistant thinking (if any).
 * @property {{ steering: string[], followUp: string[] }} queue
 *           Pending steering / follow-up messages (mirror of pi's session
 *           queues). Populated by `queue_update` events.
 * @property {ChatMessage[]} pending
 *           Messages this tab sent that the agent hasn't taken yet. Kept
 *           apart from `messages` and drawn below everything else: a message
 *           sent mid-turn reaches the agent only after its current step, so
 *           it belongs wherever pi's `message_end` echo lands, not where the
 *           transcript ended when it was typed.
 */

/** Initial empty state for a transcript reducer. */
export function initialTranscriptState() {
  return {
    messages: [],
    streamingText: "",
    streamingThinking: "",
    queue: { steering: [], followUp: [] },
    pending: [],
    /** Compaction status. `active` toggles on compaction_start / -_end so
     *  the UI can render a "compacting…" indicator while it runs. After
     *  it ends, `lastResult` lingers until the next compaction so users
     *  can see what happened (briefly mirrored as a system-style block). */
    compaction: { active: false, reason: null, lastResult: null },
  };
}

/**
 * Apply a pi SDK event (already normalized by the server) to a transcript state.
 * Pure: never mutates its input; returns a new state.
 *
 * Event shape matches what the server broadcasts via WebSocket:
 *   { type: "message_start", role: "assistant" }
 *   { type: "message_update", updateType: "text_delta", delta: "..." }
 *   { type: "message_update", updateType: "thinking_delta", delta: "..." }
 *   { type: "message_end", role: "assistant" }
 *   { type: "tool_execution_start", toolName, toolCallId, args }
 *   { type: "tool_execution_end", toolName, toolCallId, isError, result: { content: [{type:"text", text}] } }
 *
 * @param {TranscriptState} state
 * @param {Record<string, unknown>} event
 * @param {number} [now] timestamp for generated messages (defaults to Date.now)
 * @returns {TranscriptState}
 */
export function reduceEvent(state, event, now) {
  const ts = now ?? Date.now();
  const messages = state.messages;
  let streamingText = state.streamingText;
  let streamingThinking = state.streamingThinking;

  switch (event.type) {
    case "agent_end":
      return {
        ...state,
        messages: messages.map((msg) => msg.toolStatus === "running" ? { ...msg, toolStatus: "unknown" } : msg),
      };

    case "queue_update": {
      // Pi emits queue_update whenever the session's steering / follow-up
      // queues change — either because the user added a message during a
      // streaming turn, or because the engine consumed one. Tracking this
      // lets the UI render queue chips above the input.
      const steering = Array.isArray(event.steering) ? [...event.steering] : [];
      const followUp = Array.isArray(event.followUp) ? [...event.followUp] : [];
      return {
        ...state,
        queue: { steering, followUp },
      };
    }

    case "compaction_start":
      // Pi fires this both for `/compact` (manual) and for auto-compaction
      // when context fills up. Either way, surface it: hold the indicator
      // open until compaction_end clears `active`.
      return {
        ...state,
        compaction: {
          active: true,
          reason: typeof event.reason === "string" ? event.reason : null,
          lastResult: state.compaction?.lastResult ?? null,
        },
      };

    case "compaction_end":
      // Keep the outcome visible until another compaction completes. Errors
      // must not be mistaken for success just because they weren't aborts.
      return {
        ...state,
        compaction: {
          active: false,
          reason: null,
          lastResult: {
            reason: typeof event.reason === "string" ? event.reason : null,
            aborted: !!event.aborted,
            willRetry: !!event.willRetry,
            errorMessage: typeof event.errorMessage === "string" ? event.errorMessage : null,
            result: event.result && typeof event.result === "object" ? {
              tokensBefore: event.result.tokensBefore,
              estimatedTokensAfter: event.result.estimatedTokensAfter,
            } : null,
            ts,
          },
        },
      };

    case "message_start":
      if (event.role === "assistant") {
        streamingText = "";
        streamingThinking = "";
      }
      break;

    case "message_update": {
      if (event.updateType === "text_delta") {
        streamingText = streamingText + (event.delta || "");
      } else if (event.updateType === "thinking_delta") {
        streamingThinking = streamingThinking + (event.delta || "");
      }
      break;
    }

    case "message_end": {
      if (event.role === "user") {
        return appendUserMessage(state, event, ts);
      }
      if (event.role === "assistant") {
        const newMsgs = [...messages];
        if (streamingThinking) {
          newMsgs.push({ role: "thinking", content: streamingThinking, ts });
        }
        if (streamingText) {
          newMsgs.push({ role: "assistant", content: streamingText, ts });
        }
        return {
          ...state,
          messages: newMsgs,
          streamingText: "",
          streamingThinking: "",
          queue: state.queue,
        };
      }
      break;
    }

    case "tool_execution_start":
      return {
        ...state,
        messages: [
          ...messages,
          {
            role: "tool",
            content: "",
            toolName: event.toolName,
            toolCallId: event.toolCallId,
            args: event.args,
            toolStatus: "running",
            ts,
          },
        ],
        streamingText,
        streamingThinking,
        queue: state.queue,
      };

    case "tool_execution_end": {
      let resultText = "";
      const result = event.result;
      if (result && Array.isArray(result.content)) {
        resultText = result.content
          .filter((c) => c && c.type === "text")
          .map((c) => c.text)
          .join("\n");
      }
      return {
        ...state,
        messages: [
          ...messages.map((msg) => msg.role === "tool" && event.toolCallId && msg.toolCallId === event.toolCallId
            ? { ...msg, toolStatus: event.isError ? "failed" : "completed" }
            : msg),
          {
            role: "tool_result",
            content: resultText,
            toolName: event.toolName,
            toolCallId: event.toolCallId,
            isError: !!event.isError,
            ts,
          },
        ],
        streamingText,
        streamingThinking,
        queue: state.queue,
      };
    }
  }

  return { ...state, messages, streamingText, streamingThinking };
}

/** Fold a `message_end` event for a user message into the transcript.
 *
 *  Pi emits message_start/message_end for every user turn, whoever
 *  authored it: the browser, `pru send` from a human shell, another agent
 *  delegating work, or a steering message being consumed mid-turn. Before
 *  we handled it here, only the browser tab that typed the message showed
 *  it (via the optimistic append in app.js) — everything else stayed
 *  invisible until the next history refetch on turn end, so an agent you
 *  launched-and-briefed appeared to be working on nothing.
 *
 *  The sending tab already shows the message in `state.pending` (see
 *  addPendingMessage), so the echo takes the first pending message with
 *  the same text off that list as it appends the row here, at the point
 *  the agent actually read it. One pending message per echo keeps a
 *  deliberate "continue" / "continue" pair intact.
 */
function appendUserMessage(state, event, ts) {
  const content = typeof event.text === "string" ? event.text : "";
  const images = Array.isArray(event.images) ? event.images : [];
  // Nothing to draw. Pi has no reason to emit this, but an empty row in
  // the transcript would be worse than skipping it.
  if (!content && images.length === 0) return state;

  // From another agent: never the echo of something this tab typed, so it
  // must not confirm a pending optimistic row with the same text.
  const from = agentSender(event.from);
  if (from) {
    return {
      ...state,
      messages: [
        ...state.messages,
        { role: "user", content, ts, from, ...(images.length > 0 ? { images } : {}) },
      ],
    };
  }
  // From a fired watch: likewise never an echo of this tab.
  const watch = watchSource(event.watch);
  if (watch) {
    return {
      ...state,
      messages: [...state.messages, { role: "user", content, ts, watch }],
    };
  }

  const pending = state.pending ?? [];
  const pendingIdx = pending.findIndex((m) => m.content === content);
  let row = { role: "user", content, ts, ...(images.length > 0 ? { images } : {}) };
  if (pendingIdx !== -1) {
    // The images this tab attached are already decoded; keep them when the
    // echo has none to offer.
    const sent = pending[pendingIdx];
    if (images.length === 0 && sent.images) row = { ...row, images: sent.images };
  }
  return {
    ...state,
    messages: [...state.messages, row],
    ...(pendingIdx !== -1 ? { pending: pending.filter((_, i) => i !== pendingIdx) } : {}),
  };
}

let nextPendingId = 1;

/** Add a message this tab is sending, to show until the agent takes it. */
export function addPendingMessage(state, msg) {
  const row = { ...msg, role: "user", pending: true, pendingId: nextPendingId++ };
  return { ...state, pending: [...(state.pending ?? []), row] };
}

/** Drop one pending message per entry of `texts`, e.g. queued messages an
 *  interrupt handed back to the composer, or a send that failed. */
export function dropPendingMessages(state, texts) {
  let pending = state.pending ?? [];
  if (pending.length === 0) return state;
  for (const text of texts) {
    const i = pending.findIndex((m) => m.content === text);
    if (i !== -1) pending = pending.filter((_, j) => j !== i);
  }
  return pending === state.pending ? state : { ...state, pending };
}

/** The pending messages still waiting after history was refetched. A
 *  refetch can land before the WebSocket echo of a message it already
 *  contains; each user message the new history has beyond the old one
 *  accounts for one pending message with that text. When the agent is idle
 *  with nothing queued, nothing is waiting any more: a message that never
 *  showed up in history (an extension command, say) is dropped too. */
export function pendingAfterHistory(pending, prevMessages, nextMessages, idle) {
  if (!pending || pending.length === 0) return pending ?? [];
  if (idle) return [];
  const own = (m) => m.role === "user" && !m.from && !m.watch;
  const extra = new Map();
  for (const m of nextMessages) if (own(m)) extra.set(m.content, (extra.get(m.content) ?? 0) + 1);
  for (const m of prevMessages) if (own(m) && extra.has(m.content)) extra.set(m.content, extra.get(m.content) - 1);
  const out = pending.filter((m) => {
    const n = extra.get(m.content) ?? 0;
    if (n <= 0) return true;
    extra.set(m.content, n - 1);
    return false;
  });
  return out.length === pending.length ? pending : out;
}

/** `{id, name}` of an agent sender, or null if `from` isn't one. */
/** `{id, kind, summary}` of the watch that sent a message, or null. */
function watchSource(watch) {
  if (!watch || typeof watch !== "object") return null;
  if (typeof watch.id !== "string" || typeof watch.summary !== "string") return null;
  return { id: watch.id, kind: typeof watch.kind === "string" ? watch.kind : "", summary: watch.summary };
}

function agentSender(from) {
  if (!from || typeof from !== "object") return null;
  if (typeof from.id !== "string" || typeof from.name !== "string") return null;
  return { id: from.id, name: from.name };
}

/** Apply a sequence of events to an initial (or provided) state. */
export function reduceEvents(events, initial, now) {
  let state = initial ?? initialTranscriptState();
  for (const e of events) {
    state = reduceEvent(state, e, now);
  }
  return state;
}

// --- HTML rendering ---

/** Build a stable key for a message so expand/collapse state and DOM
 *  reconciliation both survive re-renders. Tool messages key on their
 *  call ID so collapsing/expanding doesn't move them; non-tool messages
 *  key on their array index (which is append-only in our flow). */
export function messageKey(msg, idx) {
  if (msg.pendingId !== undefined) return `pending:${msg.pendingId}`;
  return msg.toolCallId ? `tc:${msg.toolCallId}:${msg.role}` : `msg:${idx}`;
}

/** Stable keys for the in-flight streaming bubbles. They share the same
 *  DOM nodes turn-after-turn, so app.js's reconciliation can update them
 *  in place rather than creating + destroying. */
export const STREAMING_TEXT_KEY = "streaming-text";
export const STREAMING_THINKING_KEY = "streaming-thinking";

/**
 * Render a single ChatMessage to HTML.
 * @param {ChatMessage} msg
 * @param {number} idx
 * @param {Set<string>} [expandedItems]
 * @param {{ rawAssistant?: boolean, agentId?: string }} [opts]
 */
/** Render an array of {dataUrl | url, mimeType} as a wrapping flex row of
 *  small thumbnails. Click expands the full image in a new tab.
 *  Returns "" for an empty / missing array so callers can interpolate
 *  unconditionally. Used by both user and tool-result message renderers. */
function renderInlineImages(images) {
  if (!Array.isArray(images) || images.length === 0) return "";
  // Flat pi-cli layout: thumbnails left-align inside the message row
  // (the parent row already provides the column padding). Was
  // `justify-end max-w-[80%]` back when user messages were
  // right-aligned bubbles.
  let html = `<div class="flex flex-wrap gap-1 justify-start">`;
  for (const img of images) {
    if (!img) continue;
    const url = isRasterDataUrl(img.dataUrl) ? img.dataUrl : isHistoryImageUrl(img.url) ? img.url : null;
    if (!url) continue;
    const src = escHtml(url);
    html += `<a href="${src}" target="_blank" rel="noopener noreferrer" class="block">
      <img src="${src}" alt="attached ${escHtml(img.mimeType || "image")}" class="max-h-48 max-w-full rounded border border-base16-300 object-contain bg-base16-100" />
    </a>`;
  }
  html += `</div>`;
  return html;
}

export function renderMessage(msg, idx, expandedItems, opts) {
  const expanded = expandedItems ?? new Set();
  const rawAssistant = !!(opts && opts.rawAssistant);

  // Every top-level wrapper carries a stable `data-msg-key` so app.js's
  // reconciler can identify it across renders and avoid rebuilding the
  // entire transcript whenever a single message arrives or updates.
  // Named `wrapKey` rather than `key` to avoid shadowing the inner
  // `const key = messageKey(...)` declarations in the thinking / tool /
  // tool_result branches below (TDZ would fire otherwise).
  const wrapKey = msg.streaming
    ? (msg.role === "thinking" ? STREAMING_THINKING_KEY : STREAMING_TEXT_KEY)
    : messageKey(msg, idx);

  if (msg.role === "user") {
    // Pi-cli style: user messages are inline in the flat transcript,
    // NOT a right-aligned colored bubble. They sit at the same indent
    // as assistant content with a slightly lighter bg-tint strip
    // running the full width of the message column -- mirrors pi-tui's
    // input-recall band (visible in the user's reference screenshot:
    // "oh you made symlinks? can you just copy them in?").
    //
    // The text itself is colored slightly brighter than assistant prose
    // so you can scan the transcript and spot your own utterances
    // without needing a bubble border.
    //
    // User text goes through the SAME pi-tui markdown renderer the
    // assistant uses. Pi-cli does this -- a `> quoted line` in user
    // input renders with the `│ ` blockquote bar + italic body, bold
    // / italic / inline-code / lists all work. Falls back to the
    // plain-text `<pre>` when no widthCols (tests / preview).
    //
    // Image attachments stack above the text on the same row.
    const imagesHtml = renderInlineImages(msg.images);
    let userBody = "";
    if (msg.content) {
      if (opts && opts.widthCols) {
        userBody = renderMessageMarkdown(msg.content, { widthCols: opts.widthCols, flow: opts.flow });
      } else {
        userBody = `<pre class="whitespace-pre-wrap">${escHtml(msg.content)}</pre>`;
      }
    }
    // A message from another agent gets its own tint and a label naming
    // the sender (a button that opens that chat), so it doesn't read as
    // something the user typed.
    const from = agentSender(msg.from);
    const watch = from ? null : watchSource(msg.watch);
    const rowClass = from ? "pi-row-agent-msg" : watch ? "pi-row-watch-msg" : "pi-row-user";
    const fromHtml = from
      ? `<div class="agent-msg-label">from agent <button type="button" class="agent-msg-sender" data-open-agent="${escHtml(from.id)}" title="Open ${escHtml(from.name)} (${escHtml(from.id)})">${escHtml(from.name)}</button></div>`
      : watch
        ? `<div class="watch-msg-label" title="${escHtml(watch.summary)}">watch ${escHtml(watch.id)} fired</div>`
        : "";
    return `
      <div class="message-enter pi-row ${rowClass} flex flex-col gap-1 px-4 py-3" data-msg-key="${wrapKey}">
        ${fromHtml}
        ${imagesHtml}
        ${userBody ? renderMessagePreview(userBody, wrapKey, expanded, "message") : ""}
      </div>`;
  }

  if (msg.role === "assistant") {
    if (msg.streaming) {
      // Use exactly the same renderer as app.js's incremental updates.
      // The stable outer div allows switching between terminal <pre> and
      // flow-layout math without putting block elements inside a <pre>.
      const streamBody = renderMessageMarkdown(msg.content, {
        widthCols: opts?.widthCols,
        flow: opts?.flow,
        raw: rawAssistant || !opts?.widthCols,
        cursor: '<span class="animate-pulse text-base16-green streaming-cursor">▊</span>',
      });
      return `
        <div class="message-enter pi-row pi-row-assistant px-4 py-1.5" data-msg-key="${wrapKey}">
          <div id="streaming-body">${streamBody}</div>
        </div>`;
    }
    // Math uses browser flow layout; ordinary messages retain the
    // width-aware terminal renderer. The raw toggle bypasses both.
    const body = renderMessageMarkdown(msg.content, {
      widthCols: opts?.widthCols,
      flow: opts?.flow,
      raw: rawAssistant,
      agentId: opts?.agentId,
      quotable: true,
    });
    return `
      <div class="message-enter pi-row pi-row-assistant px-4 py-1.5" data-msg-key="${wrapKey}">
        ${body}
      </div>`;
  }

  if (msg.role === "thinking") {
    return `
      <div class="message-enter pi-row pi-row-thinking px-4 py-2" data-msg-key="${escHtml(wrapKey)}">
        <div class="thinking-label">thinking${msg.streaming ? "…" : ""}</div>
        <div${msg.streaming ? ' id="streaming-thinking-body"' : ""} class="thinking-content">${renderThinkingBody(msg.content, wrapKey, expanded, opts, msg.streaming)}</div>
      </div>`;
  }

  if (msg.role === "tool" && msg.agentSends) {
    return renderAgentSend(msg, messageKey(msg, idx), expanded, opts);
  }

  if (msg.role === "tool") {
    const desc = describeToolCall(msg.toolName, msg.args);
    const key = messageKey(msg, idx);
    const args = parseToolArgs(msg.args);
    const language = desc.language || (msg.toolName?.toLowerCase() === "write"
      ? toolLanguageFromPath(args?.path || args?.file_path) : "");
    const status = msg.toolStatus === "running" && opts?.agentRunning === false ? "unknown" : msg.toolStatus;
    const bodyHtml = renderToolBody({ ...desc, language, key, expanded, label: "Input" });
    // Bash commands live in the highlighted body, not a duplicated/truncated subtitle.
    const subtitle = msg.toolName?.toLowerCase() === "bash" ? "" : desc.subtitle;
    return `
      <div class="message-enter pi-row pi-row-tool pi-row-tool-call px-4 py-1" data-msg-key="${escHtml(key)}">
        <div class="tool-header">
          <span class="text-base16-cyan font-semibold">${escHtml(desc.header)}</span>
          ${subtitle ? `<span class="tool-subtitle">${escHtml(subtitle)}</span>` : ""}
          ${renderToolStatus(status)}
        </div>
        ${bodyHtml}
      </div>`;
  }

  if (msg.role === "tool_result") {
    const isError = !!msg.isError;
    const contentStr = typeof msg.content === "string" ? msg.content : String(msg.content ?? "");
    const summary = describeToolResult(msg.toolName, contentStr, isError);
    const key = messageKey(msg, idx);
    // Some tools answer with boilerplate written for the model (todo
    // lists say "…continue to use the todo list…" after every write).
    // The call row already shows the content; drop the echo.
    const hasBody =
      contentStr.trim().length > 0 && !hidesToolResultBody(msg.toolName, isError);
    const toolName = msg.toolName || "done";
    // Image attachments stay visible independently of the text preview.
    const imagesHtml = renderInlineImages(msg.images);
    const hasImages = imagesHtml.length > 0;
    const bodyHtml = hasBody
      ? renderToolBody({ body: contentStr, language: toolResultLanguage(msg.toolName, msg.args, contentStr, isError), key, expanded, label: "Output" })
      : "";
    const imagesWrap = hasImages ? `<div class="mt-1">${imagesHtml}</div>` : "";
    const imageLabelSuffix = hasImages
      ? ` <span class="text-base16-500">· ${msg.images.length} image${msg.images.length === 1 ? "" : "s"}</span>`
      : "";
    const nameClass = isError ? "text-base16-red font-semibold" : "text-base16-cyan font-semibold";
    return `
      <div class="message-enter pi-row pi-row-tool pi-row-tool-result px-4 py-1" data-msg-key="${escHtml(key)}">
        <div class="tool-header">
          <span class="${nameClass}">${escHtml(toolName)}</span>
          ${summary ? `<span class="text-base16-500">— ${escHtml(summary)}</span>` : ""}
          ${imageLabelSuffix}
          ${renderToolStatus(isError ? "failed" : "completed")}
        </div>
        ${bodyHtml}
        ${imagesWrap}
      </div>`;
  }

  if (msg.role === "system") {
    // A refused turn poisons the context for every message after it, so the
    // row carries the way out: roll the chat back to before the turn.
    const rollback = msg.blocked && typeof msg.ts === "number"
      ? `<div class="mt-1"><button type="button" data-rollback-ts="${msg.ts}" class="text-xs px-2 py-1 rounded bg-base16-orange/20 text-base16-orange hover:bg-base16-orange/30 cursor-pointer" title="Drop this turn from the agent's context and put your message back in the input box. Files changed and commands run in the turn are not undone.">roll back to before this turn</button></div>`
      : "";
    return `
      <div class="message-enter pi-row pi-row-system px-4 py-1" data-msg-key="${wrapKey}">
        <div class="text-base16-orange/80 bg-base16-orange/10 rounded px-2 py-1">${escHtml(msg.content)}${rollback}</div>
      </div>`;
  }

  return "";
}

/** Shared by the initial row and incremental thinking updates. Markdown and
 * folding stay identical while streaming and after a turn is finalized. */
export function renderThinkingBody(text, key, expanded, opts, streaming = false) {
  const body = renderMessageMarkdown(text, {
    widthCols: opts?.widthCols,
    flow: opts?.flow,
    cursor: streaming ? '<span class="animate-pulse text-base16-500 streaming-cursor">▊</span>' : "",
  });
  return renderMessagePreview(body, key, expanded, "thinking");
}

function renderToolStatus(status) {
  const label = { running: "Running", completed: "Completed", failed: "Failed" }[status] || "No result";
  const state = ["running", "completed", "failed"].includes(status) ? status : "unknown";
  return `<span class="tool-status tool-status-${state}"${state === "running" ? ' role="status"' : ""}>${state === "running" ? '<span class="tool-spinner" aria-hidden="true"></span>' : ""}${label}</span>`;
}

/** Render a full transcript (final messages + in-flight streaming).
 *  Returns an HTML string.
 *
 *  Tool inputs and outputs each show a compact preview by default; keys in
 *  expandedItems reveal their full content, independently of other rows.
 *
 *  Pass `opts.rawAssistant = true` to render every assistant message as its
 *  plain markdown source instead of rendered HTML (global raw-view toggle).
 *
 *  @param {TranscriptState} state
 *  @param {Set<string>} [expandedItems]
 *  @param {{ rawAssistant?: boolean, agentId?: string }} [opts]
 */
export function renderTranscript(state, expandedItems, opts) {
  return renderTranscriptBlocks(state, expandedItems, opts)
    .map((b) => b.html)
    .join("");
}

/** Same content as `renderTranscript`, but split into per-message blocks
 *  with stable `key`s so app.js can reconcile against the existing DOM and
 *  avoid rebuilding the whole transcript on every event. Each `key` matches
 *  the `data-msg-key` attribute on the block's top-level wrapper.
 *
 *  Blocks emitted, in order:
 *    1. Each message rendered as its own row, keyed by
 *       `messageKey(msg, idx)` for non-tool messages and
 *       `tc:<callId>:<role>` for tool / tool_result rows.
 *    2. Streaming thinking bubble if any (key = `STREAMING_THINKING_KEY`)
 *    3. Streaming text bubble if any   (key = `STREAMING_TEXT_KEY`)
 *
 *  Previously consecutive tool/tool_result messages were grouped into a
 *  collapsible `<run:...>` widget showing `▸ N tool calls`. That widget
 *  doesn't exist in pi-cli -- pi prints each tool call inline with the
 *  surrounding prose, no group header, no fold. Tool name in cyan, tool
 *  body dim. We match that here by emitting per-message blocks always.
 *  Per-message chevrons still let the user expand/collapse a single tool
 *  body when its output is long.
 *
 *  @param {TranscriptState} state
 *  @param {Set<string>} [expandedItems]
 *  @param {{ rawAssistant?: boolean, agentId?: string, view?: TranscriptView }} [opts]
 *  @returns {{ key: string, html: string }[]}
 */
export function renderTranscriptBlocks(state, expandedItems, opts) {
  const expanded = expandedItems ?? new Set();
  const renderOpts = opts ?? {};
  const blocks = [];
  const msgs = state.messages;

  // Join by call ID, not adjacency: parallel tools can finish out of order.
  // History has no live status field; a matching result is proof of completion.
  const calls = new Map();
  const results = new Map();
  for (const msg of msgs) {
    if (!msg.toolCallId) continue;
    if (msg.role === "tool") calls.set(msg.toolCallId, msg);
    if (msg.role === "tool_result") results.set(msg.toolCallId, msg);
  }
  // Bash calls that only message other agents draw as messages, and their
  // "✓ message sent" output folds into the call's status.
  const sendCalls = agentSendCalls(msgs);
  const absorbed = new Set();
  if (sendCalls.size > 0) {
    for (let i = 0; i < msgs.length; i++) {
      const msg = msgs[i];
      if (msg.role === "tool_result" && sendCalls.has(msg.toolCallId) && agentSendSucceeded(msg)) {
        absorbed.add(i);
      }
    }
  }
  // Long chats render only their tail; `startIndex` > 0 swaps everything
  // before it for one "earlier messages" row (see app.js).
  const start = Math.max(0, Math.min(renderOpts.startIndex ?? 0, msgs.length));
  if (start > 0) {
    blocks.push({ key: OLDER_KEY, html: renderOlderRow(start) });
  }
  // Rows the view hides collapse, run by run, into one fold row that says
  // what is behind it and opens that run on click.
  const view = renderOpts.view;
  const kinds = hidesAnything(view) ? hiddenKinds(state, view, sendCalls, absorbed) : null;
  let foldOpen = false;
  for (let i = start; i < msgs.length; i++) {
    if (kinds?.[i]) {
      if (i === start || !kinds[i - 1]) {
        // Key and count the whole run, including any part of it above the
        // window, so paging in older messages doesn't close or renumber it.
        let a = i;
        while (a > 0 && kinds[a - 1]) a--;
        let b = i;
        while (b < msgs.length && kinds[b]) b++;
        const foldKey = `fold:${messageKey(msgs[a], a)}`;
        foldOpen = expanded.has(foldKey);
        blocks.push({
          key: foldKey,
          html: renderFoldRow(foldKey, msgs, kinds, a, b, results, foldOpen, renderOpts),
        });
        if (!foldOpen) {
          i = b - 1;
          continue;
        }
      }
    }
    if (absorbed.has(i)) continue;
    const orig = msgs[i];
    let msg = orig;
    const result = msg.toolCallId && results.get(msg.toolCallId);
    // `dep` is whatever else, besides the message itself, its row reads:
    // the call's result status, or the result's call args.
    let dep;
    const sends = msg.role === "tool" && sendCalls.get(msg.toolCallId);
    if (sends) {
      const status = result ? (agentSendSucceeded(result) ? "completed" : "failed") : msg.toolStatus;
      msg = { ...msg, toolStatus: status, agentSends: sends };
      dep = agentSendDep(msg, messageKey(msg, i), expanded, renderOpts);
    } else if (msg.role === "tool" && result) {
      dep = result.isError ? "failed" : "completed";
      msg = { ...msg, toolStatus: dep };
    } else if (msg.role === "tool_result" && msg.toolCallId) {
      dep = calls.get(msg.toolCallId)?.args;
      msg = { ...msg, args: dep };
    }
    const key = messageKey(msg, i);
    blocks.push({ key, html: renderMessageMemo(orig, msg, i, key, dep, expanded, renderOpts) });
  }

  // Streaming bubbles use stable keys so they share DOM across deltas.
  const i0 = msgs.length;
  if (state.streamingThinking && view?.thinking !== false) {
    blocks.push({
      key: STREAMING_THINKING_KEY,
      html: renderMessage(
        { role: "thinking", content: state.streamingThinking, ts: Date.now(), streaming: true },
        i0,
        expanded,
        renderOpts,
      ),
    });
  }
  if (state.streamingText) {
    blocks.push({
      key: STREAMING_TEXT_KEY,
      html: renderMessage(
        { role: "assistant", content: state.streamingText, ts: Date.now(), streaming: true },
        i0 + 1,
        expanded,
        renderOpts,
      ),
    });
  }

  // Compaction status row. Sits at the bottom of the transcript so it
  // doesn't displace existing messages mid-stream. Two cases:
  //   1. active: "compacting context…" with a pulsing dot.
  //   2. last result: a one-liner showing what happened (briefly).
  // We always render at least one of these when there's compaction state
  // to surface; both share the same data-msg-key so they swap in place
  // when the active state flips off.
  const c = state.compaction;
  if (c && (c.active || c.lastResult)) {
    blocks.push({
      key: COMPACTION_KEY,
      html: renderCompactionRow(c),
    });
  }

  // Messages sent but not yet taken by the agent go last, below whatever
  // it is still doing; the echo moves each one to where the agent took it.
  for (const msg of state.pending ?? []) {
    blocks.push({ key: messageKey(msg, -1), html: renderMessage(msg, -1, expanded, renderOpts) });
  }
  return blocks;
}

/**
 * Which kinds of row the transcript shows. A missing or `true` field means
 * shown.
 * @typedef {Object} TranscriptView
 * @property {boolean} [thinking]  The model's reasoning.
 * @property {boolean} [tools]     Tool calls and their results.
 * @property {boolean} [interim]   Assistant text followed by more work in
 *           the same turn, i.e. everything but the turn's last message.
 */
export const VIEW_KINDS = ["thinking", "tools", "interim"];

export function hidesAnything(view) {
  return !!view && VIEW_KINDS.some((k) => view[k] === false);
}

/** For each message, the kind it is hidden as, or null if it is shown.
 *  Messages to other agents stay visible however tool calls are set: they
 *  are part of the conversation, not of the work. */
function hiddenKinds(state, view, sendCalls, absorbed) {
  const msgs = state.messages;
  const kinds = new Array(msgs.length).fill(null);
  // Walking backwards, the first assistant text met in a turn is its final
  // message. Text still streaming is later than anything in `messages`.
  let finalSeen = !!state.streamingText;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const msg = msgs[i];
    if (msg.role === "user") {
      finalSeen = false;
    } else if (msg.role === "thinking") {
      if (view.thinking === false) kinds[i] = "thinking";
    } else if (msg.role === "tool" && sendCalls?.has(msg.toolCallId)) {
      // shown
    } else if (msg.role === "tool" || msg.role === "tool_result") {
      if (view.tools === false) kinds[i] = "tools";
    } else if (msg.role === "assistant") {
      if (finalSeen) {
        if (view.interim === false) kinds[i] = "interim";
      } else if (typeof msg.content === "string" && msg.content.trim()) {
        finalSeen = true;
      }
    }
  }
  // A send's folded-away result never renders. Inside a hidden run it
  // keeps the run whole; anywhere else it must not start a fold of its own.
  for (const i of absorbed ?? []) {
    let a = i - 1;
    while (a >= 0 && absorbed.has(a)) a--;
    let b = i + 1;
    while (b < msgs.length && absorbed.has(b)) b++;
    kinds[i] = a >= 0 && b < msgs.length && kinds[a] && kinds[b] ? "absorbed" : null;
  }
  return kinds;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

/** The row standing in for the hidden messages `a..b` (end exclusive). */
function renderFoldRow(foldKey, msgs, kinds, a, b, results, open, opts) {
  let thinking = 0;
  let calls = 0;
  let interim = 0;
  let running = null;
  for (let i = a; i < b; i++) {
    const msg = msgs[i];
    if (kinds[i] === "thinking") thinking++;
    else if (kinds[i] === "interim") interim++;
    else if (msg.role === "tool") {
      calls++;
      if (msg.toolStatus === "running" && !results.has(msg.toolCallId)) running = msg;
    }
  }
  const parts = [];
  if (calls) parts.push(plural(calls, "tool call", "tool calls"));
  if (thinking) parts.push(plural(thinking, "thinking block", "thinking blocks"));
  if (interim) parts.push(plural(interim, "interim message", "interim messages"));
  // A result whose call is shown elsewhere can be the whole run.
  if (parts.length === 0) parts.push(plural(b - a, "tool result", "tool results"));
  const runningHtml = running && opts.agentRunning !== false
    ? ` <span class="fold-running"><span class="tool-spinner" aria-hidden="true"></span>${escHtml(describeToolCall(running.toolName, running.args).header)}</span>`
    : "";
  return `
    <div class="pi-row pi-row-fold px-4 py-1" data-msg-key="${escHtml(foldKey)}">
      <button type="button" class="fold-toggle" data-toggle="${escHtml(foldKey)}" aria-expanded="${open}"><span aria-hidden="true">${open ? "▾" : "▸"}</span> ${escHtml(parts.join(" · "))}${open ? "" : " hidden"}</button>${runningHtml}
    </div>`;
}

/** Resolved sends, by tool call ID, of every bash call that only messages
 *  other agents. A `--message-file` brief written by an earlier call (the
 *  write tool, or `cat > FILE <<EOF`) is filled in from that call. */
function agentSendCalls(msgs) {
  const out = new Map();
  let files = null;
  for (const msg of msgs) {
    if (msg.role !== "tool") continue;
    const name = (msg.toolName || "").toLowerCase();
    const args = parseToolArgs(msg.args);
    if (name === "write" && args && typeof args.content === "string") {
      const path = args.path || args.file_path;
      if (typeof path === "string") (files ??= new Map()).set(path, args.content);
      continue;
    }
    if (name !== "bash") continue;
    const sends = agentSendsForCall(name, msg.args);
    if (sends && msg.toolCallId) {
      out.set(msg.toolCallId, sends.map((send) => {
        if (send.text !== null) return send;
        const text = files?.get(send.messageFile);
        return typeof text === "string" ? { ...send, text: text.replace(/\n+$/, "") } : send;
      }));
    }
    const written = briefFilesWritten(msg.args);
    if (written) for (const [path, text] of written) (files ??= new Map()).set(path, text);
  }
  return out;
}

/** Sends to the same agents with the same message, grouped so a broadcast
 *  draws once with every recipient. */
function groupSends(sends) {
  const groups = [];
  for (const send of sends) {
    const prev = groups[groups.length - 1];
    if (
      prev &&
      prev.text === send.text &&
      prev.messageFile === send.messageFile &&
      prev.followUp === send.followUp &&
      prev.asUser === send.asUser &&
      prev.attach.join("\0") === send.attach.join("\0")
    ) {
      if (!prev.targets.includes(send.target)) prev.targets.push(send.target);
    } else {
      groups.push({ ...send, targets: [send.target] });
    }
  }
  return groups;
}

/** The agent a `pru send` target names: an id, or a unique name. */
function resolveAgent(target, agents) {
  if (!Array.isArray(agents)) return null;
  const byId = agents.find((a) => a.id === target);
  if (byId) return byId;
  const byName = agents.filter((a) => a.name === target);
  return byName.length === 1 ? byName[0] : null;
}

/** Everything besides the message that a send row's HTML depends on, for
 *  the render memo. */
function agentSendDep(msg, key, expanded, opts) {
  const names = msg.agentSends.map((s) => resolveAgent(s.target, opts.agents)?.name ?? "");
  const open = [key, `${key}:cmd`, ...msg.agentSends.map((_, g) => `${key}:${g}`)].map((k) => expanded.has(k) ? 1 : 0);
  return JSON.stringify([msg.toolStatus, msg.agentSends, names, open]);
}

function renderAgentSendStatus(status) {
  const label = { running: "Sending", completed: "Sent", failed: "Failed" }[status] || "No result";
  const state = ["running", "completed", "failed"].includes(status) ? status : "unknown";
  return `<span class="tool-status tool-status-${state}"${state === "running" ? ' role="status"' : ""}>${state === "running" ? '<span class="tool-spinner" aria-hidden="true"></span>' : ""}${label}</span>`;
}

/** A bash call that only runs `pru send`, drawn as the message it sends. */
function renderAgentSend(msg, key, expanded, opts) {
  const groups = groupSends(msg.agentSends);
  const cmdKey = `${key}:cmd`;
  const cmdOpen = expanded.has(cmdKey);
  const command = parseToolArgs(msg.args)?.command ?? "";
  const status = msg.toolStatus === "running" && opts?.agentRunning === false ? "unknown" : msg.toolStatus;
  const html = groups.map((g, gi) => {
    const recipients = g.targets.map((t) => {
      const agent = resolveAgent(t, opts?.agents);
      return agent
        ? `<button type="button" class="agent-msg-sender" data-open-agent="${escHtml(agent.id)}" title="Open ${escHtml(agent.name)} (${escHtml(agent.id)})">${escHtml(agent.name)}</button>`
        : `<span class="agent-send-target">${escHtml(t)}</span>`;
    }).join(", ");
    const tags = [g.followUp ? "follow-up" : "", g.asUser ? "as user" : ""].filter(Boolean)
      .map((t) => ` <span class="agent-send-tag">${t}</span>`).join("");
    const controls = gi === 0
      ? `${renderAgentSendStatus(status)}<button type="button" class="agent-send-cmd" data-toggle="${escHtml(cmdKey)}" aria-expanded="${cmdOpen}" title="Show the bash command">${cmdOpen ? "hide" : "command"}</button>`
      : "";
    const attach = g.attach.length > 0
      ? `<div class="agent-send-attach">attached: ${g.attach.map((a) => `<code>${escHtml(a)}</code>`).join(", ")}</div>`
      : "";
    let body = "";
    if (g.text === null) {
      body = `<div class="agent-send-attach">message read from <code>${escHtml(g.messageFile)}</code></div>`;
    } else if (g.text) {
      const rendered = opts?.widthCols
        ? renderMessageMarkdown(g.text, { widthCols: opts.widthCols, flow: opts.flow })
        : `<pre class="whitespace-pre-wrap">${escHtml(g.text)}</pre>`;
      body = renderMessagePreview(rendered, gi === 0 ? key : `${key}:${gi}`, expanded, "message");
    }
    return `
        <div class="agent-send-head"><div class="agent-msg-label">to agent${g.targets.length > 1 ? "s" : ""} ${recipients}${tags}</div>${controls}</div>
        ${attach}
        ${body}`;
  }).join("");
  const cmdHtml = cmdOpen
    ? `<div class="tool-content"><div class="tool-body"><pre class="tool-code"><code class="hljs language-bash">${highlightToolCode(command, "bash")}</code></pre></div></div>`
    : "";
  return `
      <div class="message-enter pi-row pi-row-agent-send flex flex-col gap-1 px-4 py-3" data-msg-key="${escHtml(key)}">
        ${html}
        ${cmdHtml}
      </div>`;
}

/** Key of the row standing in for messages before `startIndex`. */
export const OLDER_KEY = "older";

function renderOlderRow(count) {
  return `
    <div class="older-messages px-4 py-2 text-center" data-msg-key="${OLDER_KEY}">
      <button type="button" class="text-xs text-base16-500 hover:text-base16-700 underline-offset-2 hover:underline" data-load-older>
        ${count} earlier message${count === 1 ? "" : "s"} — show all
      </button>
    </div>`;
}

/** Rendered rows, keyed by message object. The reducer never mutates a
 *  message (it builds new ones), so a message's identity plus the handful of
 *  inputs below fully determine its HTML. Without this every transcript
 *  render — one per tool call, message end, etc. — re-ran markdown and
 *  syntax highlighting over the entire conversation, which on a long chat
 *  took hundreds of milliseconds each time. */
const renderCache = new WeakMap();

function renderMessageMemo(orig, msg, idx, key, dep, expanded, opts) {
  const isExpanded = expanded.has(key);
  const widthCols = opts.widthCols;
  const flow = !!opts.flow;
  const raw = !!opts.rawAssistant;
  const agentId = opts.agentId;
  const agentRunning = opts.agentRunning;
  const hit = renderCache.get(orig);
  if (
    hit &&
    hit.idx === idx &&
    hit.dep === dep &&
    hit.isExpanded === isExpanded &&
    hit.widthCols === widthCols &&
    hit.flow === flow &&
    hit.raw === raw &&
    hit.agentId === agentId &&
    hit.agentRunning === agentRunning
  ) {
    return hit.html;
  }
  const html = renderMessage(msg, idx, expanded, opts);
  renderCache.set(orig, { idx, dep, isExpanded, widthCols, flow, raw, agentId, agentRunning, html });
  return html;
}

/** Stable key for the compaction-status block. Mirrors STREAMING_*_KEY —
 *  the row swaps between "compacting…" and "compacted" content but keeps
 *  the same DOM node, so reconciliation is a single innerHTML swap. */
export const COMPACTION_KEY = "compaction";

/** Pi's "manual" covers every compaction something asked for: `/compact`,
 *  `pru compact` run by the agent itself, and extensions that compact on
 *  their own schedule. "manual" read as "you did this", so say "requested". */
function compactionReasonLabel(reason) {
  const label = {
    manual: "requested",
    auto: "automatic",
    threshold: "automatic threshold",
    overflow: "context recovery",
  }[reason];
  return label ? ` (${label})` : "";
}

/** Errors pi raises when a compaction had nothing to do (short session, or
 *  the last entry is already a compaction summary). */
const COMPACTION_NOOP_RE = /nothing to compact|already compacted/i;

function renderCompactionRow(c) {
  if (c.active) {
    const reasonLabel = compactionReasonLabel(c.reason);
    return `
      <div class="message-enter px-2 py-1" data-msg-key="${COMPACTION_KEY}">
        <div class="flex items-baseline gap-2 text-xs text-base16-orange bg-base16-orange/10 border border-base16-orange/20 rounded px-2 py-1">
          <span class="pulse-dot text-base16-orange">●</span>
          <span>compacting context…${escHtml(reasonLabel)}</span>
        </div>
      </div>`;
  }
  const r = c.lastResult;
  if (!r) return "";
  const reasonLabel = compactionReasonLabel(r.reason);
  if (r.aborted) {
    return `
      <div class="message-enter px-2 py-1" data-msg-key="${COMPACTION_KEY}">
        <div class="flex items-baseline gap-2 text-xs text-base16-red bg-base16-red/10 border border-base16-red/20 rounded px-2 py-1">
          <span>×</span>
          <span>compaction aborted${escHtml(reasonLabel)}${r.willRetry ? " (will retry)" : ""}</span>
        </div>
      </div>`;
  }
  if (r.errorMessage && COMPACTION_NOOP_RE.test(r.errorMessage)) {
    // Pi reports "there was nothing to summarise" as an error. Nothing went
    // wrong and nothing needs doing, so don't dress it up as a failure.
    return `
      <div class="message-enter px-2 py-1" data-msg-key="${COMPACTION_KEY}">
        <div class="flex items-baseline gap-2 text-xs text-base16-500 border border-base16-700 rounded px-2 py-1">
          <span>–</span>
          <span>compaction skipped${escHtml(reasonLabel)}: ${
            /already compacted/i.test(r.errorMessage) ? "already compacted" : "nothing to compact yet"
          }</span>
        </div>
      </div>`;
  }
  if (r.errorMessage) {
    // A compaction someone asked for can simply be asked for again; only pi's
    // own (threshold / overflow) failing leaves the agent short of context.
    const hint = r.reason === "manual"
      ? ""
      : `
          <div class="mt-1">The agent may need a manual /compact or /handoff to continue.</div>`;
    return `
      <div class="message-enter px-2 py-1" data-msg-key="${COMPACTION_KEY}">
        <div role="alert" class="text-xs text-base16-red bg-base16-red/10 border border-base16-red/20 rounded px-2 py-1">
          <div>× compaction failed${escHtml(reasonLabel)}</div>
          <div class="whitespace-pre-wrap break-words mt-1">${escHtml(r.errorMessage)}</div>${hint}
        </div>
      </div>`;
  }
  if (!r.result) {
    // Older servers omit the result. An unknown outcome is not success.
    return `
      <div class="message-enter px-2 py-1" data-msg-key="${COMPACTION_KEY}">
        <div class="text-xs text-base16-orange bg-base16-orange/10 border border-base16-orange/20 rounded px-2 py-1">
          <span>compaction ended without a result${escHtml(reasonLabel)}</span>
        </div>
      </div>`;
  }
  const { tokensBefore, estimatedTokensAfter } = r.result;
  const tokenLabel = Number.isFinite(tokensBefore) && tokensBefore >= 0 &&
    Number.isFinite(estimatedTokensAfter) && estimatedTokensAfter >= 0
    ? ` — ${tokensBefore.toLocaleString("en-US")} → ~${estimatedTokensAfter.toLocaleString("en-US")} tokens`
    : "";
  return `
    <div class="message-enter px-2 py-1" data-msg-key="${COMPACTION_KEY}">
      <div class="flex items-baseline gap-2 text-xs text-base16-green bg-base16-green/10 border border-base16-green/20 rounded px-2 py-1">
        <span>✓</span>
        <span>context compacted${escHtml(reasonLabel)}${escHtml(tokenLabel)}</span>
      </div>
    </div>`;
}

// Re-export helpers app.js needs.
export { shortenPath, relTime };
