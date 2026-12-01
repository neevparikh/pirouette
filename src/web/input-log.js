// src/web/input-log.js
//
// A rolling record of what reached the message box: pastes, shortcut
// chords, edits, focus changes and long main-thread stalls. It exists for
// "the dictation tool / password manager / extension didn't put its text in
// the box" reports, which can't be diagnosed after the fact any other way:
// whether the page was never sent a paste, was sent one and declined it, or
// was sent one with the wrong clipboard are three different bugs that look
// the same from the outside.
//
// What it never records is content. An entry holds an event's type, the
// length of any text involved, and the state of the page around it. Plain
// typing is counted, not listed, and a key is only named when it was
// pressed with Cmd or Ctrl (a shortcut, not text).
//
// Pure functions over event-like objects, so the rules are unit-testable
// without a DOM; app.js owns the listeners.

export const INPUT_LOG_LIMIT = 150;

/** Events app.js listens for on `window` (capture) to feed the log. */
export const INPUT_LOG_EVENTS = [
  "keydown",
  "paste",
  "beforeinput",
  "input",
  "compositionstart",
  "compositionend",
  "focus",
  "blur",
];

/** `inputType`s that are ordinary typing: counted, not listed one by one. */
const TYPING = new Set([
  "insertText",
  "insertLineBreak",
  "insertCompositionText",
  "deleteContentBackward",
  "deleteContentForward",
]);

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta"]);

function nodeLabel(node) {
  if (!node) return null;
  if (node.id) return `#${node.id}`;
  if (node.tagName) return node.tagName.toLowerCase();
  return "window";
}

/**
 * Reduce a DOM event to a log entry, or `null` if it isn't worth a line.
 *
 * @param {object} e event-like: `type`, `target`, and the fields of
 *   KeyboardEvent / ClipboardEvent / InputEvent as applicable
 * @returns {object | null}
 */
export function describeInputEvent(e) {
  const entry = { type: e.type, target: nodeLabel(e.target) };
  // A synthetic event (script-dispatched) is the exception worth seeing.
  if (e.isTrusted === false) entry.untrusted = true;

  switch (e.type) {
    case "keydown": {
      // Chords only. An unmodified key is text being typed, which shows up
      // as a counted edit below and must not be logged key by key.
      if (!e.metaKey && !e.ctrlKey) return null;
      if (MODIFIER_KEYS.has(e.key)) return null;
      const mods = [e.metaKey && "Cmd", e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift"];
      const key = typeof e.key === "string" && e.key.length === 1 ? e.key.toUpperCase() : e.key;
      entry.key = [...mods.filter(Boolean), key].join("+");
      if (e.repeat) entry.repeat = true;
      return entry;
    }
    case "paste": {
      const data = e.clipboardData;
      entry.types = [...(data?.types ?? [])];
      entry.textLen = data?.getData?.("text/plain")?.length ?? 0;
      entry.files = [...(data?.items ?? [])].filter((i) => i.kind === "file").length;
      return entry;
    }
    case "beforeinput":
    case "input": {
      entry.inputType = e.inputType || "(none)";
      const len = typeof e.data === "string" ? e.data.length : null;
      if (len !== null) entry.dataLen = len;
      // One character at a time is typing. Many characters in one
      // insertText is something inserting text for the user (dictation,
      // autofill, an IME commit), which is exactly what we're here to see.
      if (TYPING.has(entry.inputType) && (len === null || len <= 1)) {
        // `input` alone stands for a typed character: logging its
        // `beforeinput` too would alternate with it and defeat the count.
        if (e.type === "beforeinput") return null;
        // A run mixes insertions and deletions, so it carries neither.
        return { type: entry.type, target: entry.target, ...(entry.untrusted && { untrusted: true }), typing: true };
      }
      return entry;
    }
    case "compositionstart":
    case "compositionend":
      return entry;
    case "focus":
    case "blur":
      return entry;
    default:
      return null;
  }
}

/**
 * The log itself: a bounded list that folds runs of typing into one entry.
 *
 * @param {{ limit?: number, now?: () => number }} [opts]
 */
export function createInputLog(opts = {}) {
  const limit = opts.limit ?? INPUT_LOG_LIMIT;
  const now = opts.now ?? (() => Date.now());
  /** @type {object[]} */
  const entries = [];

  return {
    entries,
    /** Append an entry (from describeInputEvent, or any `{ type, ... }`),
     *  stamped with the time. Returns the stored entry, which the caller
     *  may fill in further (e.g. `prevented`, known only after dispatch). */
    record(entry, context = {}) {
      const at = now();
      const last = entries[entries.length - 1];
      if (entry.typing && last?.typing && last.type === entry.type && last.target === entry.target) {
        last.count += 1;
        last.until = at;
        return last;
      }
      const stored = { at, ...entry, ...context };
      if (entry.typing) stored.count = 1;
      entries.push(stored);
      if (entries.length > limit) entries.shift();
      return stored;
    },
  };
}

function clock(ms) {
  const d = new Date(ms);
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

function formatEntry(entry) {
  const { at, until, type, typing, count, ...rest } = entry;
  const what = typing ? `${type} typing x${count}${until ? ` (until ${clock(until)})` : ""}` : type;
  const fields = Object.entries(rest)
    .filter(([, v]) => v !== null && v !== undefined && v !== false && !(Array.isArray(v) && v.length === 0))
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(",") : v}`);
  return [clock(at), what, ...fields].join(" ");
}

/**
 * Render the log as text for a bug report.
 *
 * @param {object[]} entries
 * @param {Record<string, unknown>} [page] facts about the page right now
 * @param {number} [nowMs]
 */
export function formatInputLog(entries, page = {}, nowMs = Date.now()) {
  const facts = Object.entries(page)
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => `${k}=${v}`);
  const lines = [
    `Input log at ${clock(nowMs)} (${entries.length} entries, oldest first; no text content is recorded)`,
    ...(facts.length ? [facts.join(" ")] : []),
    ...(entries.length ? entries.map(formatEntry) : ["(nothing recorded)"]),
  ];
  return lines.join("\n");
}
