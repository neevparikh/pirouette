// Keyboard shortcuts for reading and answering a chat without the mouse:
// move a highlight over the passages of the agent's messages, quote the
// highlighted one into the reply, and step between chats and projects.
//
// Every shortcut is Alt (Option on a Mac) plus a key, so it works while the
// caret is in the message box. With focus outside any text field the same
// keys work without Alt, apart from the arrows, which scroll.

/** Shortcut → action, by physical key: Option+letter types a symbol on a
 *  Mac, so `e.key` isn't the letter. */
const ACTIONS = {
  ArrowUp: "passage-prev",
  KeyK: "passage-prev",
  ArrowDown: "passage-next",
  KeyJ: "passage-next",
  Enter: "quote",
  KeyR: "quote",
  BracketLeft: "chat-prev",
  BracketRight: "chat-next",
};
const SHIFTED = {
  "passage-prev": "message-prev",
  "passage-next": "message-next",
  "chat-prev": "project-prev",
  "chat-next": "project-next",
};
/** Keys that only make sense with focus outside a text field. */
const BARE_ONLY = { KeyI: "focus-input", Slash: "focus-input" };

export const SHORTCUT_HELP = [
  "Hold Alt (Option on a Mac) with each key. When the cursor isn't in a text box, the letter and bracket keys also work without it.",
  "",
  "Alt+↑ / Alt+↓  (or K / J)   highlight the previous / next passage of the agent's messages",
  "Alt+Shift+↑ / ↓  (or K / J)   jump to the previous / next agent message",
  "Alt+Enter  (or R)   quote the highlighted passage in your reply",
  "Alt+[ / Alt+]   previous / next chat in the sidebar",
  "Alt+Shift+[ / ]   previous / next project",
  "Alt+Shift+A   archive the open chat and move to the next one (unarchive it, if it is archived)",
  "",
  "Without Alt only:  I or /  put the cursor in the message box,  ?  show this list",
  "Esc  interrupt the agent; when it isn't running, clear the highlight",
].join("\n");

/**
 * The action a keydown asks for, or null when it isn't a shortcut.
 *
 * @param {{ code?: string, altKey?: boolean, shiftKey?: boolean, ctrlKey?: boolean, metaKey?: boolean, isComposing?: boolean }} e
 * @param {object} [where]
 * @param {boolean} [where.typing]     focus is in a text field
 * @param {boolean} [where.onControl]  focus is on a button, link or other
 *   control that Enter activates
 * @returns {string | null}
 */
export function shortcutAction(e, { typing = false, onControl = false } = {}) {
  // Ctrl+Alt is how Windows reports AltGr, which types characters.
  if (e.ctrlKey || e.metaKey || e.isComposing) return null;
  if (!e.altKey) {
    if (typing) return null;
    if (e.code === "ArrowUp" || e.code === "ArrowDown") return null;
    if (e.code === "Enter" && onControl) return null;
    if (e.code === "Slash" && e.shiftKey) return "help";
    if (!e.shiftKey && BARE_ONLY[e.code]) return BARE_ONLY[e.code];
  }
  // Shift only: a slip of the finger shouldn't put a chat away.
  if (e.code === "KeyA") return e.shiftKey ? "archive" : null;
  const action = ACTIONS[e.code];
  if (!action) return null;
  return e.shiftKey ? SHIFTED[action] ?? null : action;
}

/** The entry `delta` places from `current` in `list`, or null at either
 *  end. With no current entry, stepping forward starts at the first and
 *  stepping back at the last. */
export function adjacent(list, current, delta) {
  if (!list.length) return null;
  const i = list.indexOf(current);
  if (i < 0) return delta > 0 ? list[0] : list[list.length - 1];
  return list[i + delta] ?? null;
}

const PASSAGE = "[data-quote]";
const ROW = ".pi-row-assistant";

/**
 * A highlight that steps over the quotable passages of the agent's messages.
 * The transcript replaces a message's element when it re-renders, so the
 * highlight is remembered by position (message key + index in the message)
 * and `restore()` puts it back; call that after every render.
 *
 * @param {HTMLElement} $messages  the scrolling transcript
 */
export function createPassageCursor($messages, { className = "kbd-target" } = {}) {
  let el = null;
  let pos = null; // { key, index, text }

  const passages = (root) => [...root.querySelectorAll(PASSAGE)];
  const rowOf = (passage) => passage.closest(ROW);
  const rows = () => [...$messages.querySelectorAll(ROW)].filter((row) => row.querySelector(PASSAGE));
  const all = () => [...$messages.querySelectorAll(`${ROW} ${PASSAGE}`)];

  function clear() {
    el?.classList.remove(className);
    el = null;
    pos = null;
  }

  function mark(target) {
    if (target !== el) el?.classList.remove(className);
    el = target;
    el.classList.add(className);
    const row = rowOf(el);
    pos = {
      key: row.getAttribute("data-msg-key"),
      index: passages(row).indexOf(el),
      text: el.getAttribute("data-quote"),
    };
    return el;
  }

  function set(target) {
    mark(target);
    el.scrollIntoView?.({ block: "nearest" });
    return el;
  }

  /** The highlighted element, re-found if a render replaced it. */
  function restore() {
    if (!pos) return null;
    if (el?.isConnected && $messages.contains(el)) return el;
    const row = rows().find((r) => r.getAttribute("data-msg-key") === pos.key);
    const found = row && passages(row)[pos.index];
    if (found?.getAttribute("data-quote") !== pos.text) {
      clear();
      return null;
    }
    return mark(found);
  }

  return {
    clear,
    restore,
    /** Markdown source of the highlighted passage, or "". */
    text: () => restore()?.getAttribute("data-quote") || "",
    /** Step `delta` passages. With nothing highlighted, back starts at the
     *  last passage and forward at the top of the last message. */
    move(delta) {
      const list = all();
      if (!list.length) return null;
      const current = restore();
      if (!current) return set(delta < 0 ? list[list.length - 1] : passages(rowOf(list[list.length - 1]))[0]);
      const next = list[list.indexOf(current) + delta];
      return next ? set(next) : current;
    },
    /** Step `delta` messages, landing on the message's first passage.
     *  Stepping back from further down a message goes to its top first. */
    moveMessage(delta) {
      const list = rows();
      if (!list.length) return null;
      const current = restore();
      if (!current) return set(passages(list[list.length - 1])[0]);
      const own = rowOf(current);
      const top = passages(own)[0];
      const row = delta < 0 && current !== top ? own : list[list.indexOf(own) + delta];
      return row ? set(passages(row)[0]) : current;
    },
  };
}
