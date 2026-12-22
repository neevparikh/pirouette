// Reply to one part of an assistant message. The markdown renderers stamp
// each paragraph, list item, code block, table, … with its markdown source
// in `data-quote`; hovering its text tints it and shows a reply button in the
// row's left gutter, and clicking the block or the button appends that
// source to the message box as a `> ` blockquote. The same works in the
// side panel (side-panel.js), whose section bodies are each one big "row".
// Where blocks can be removed (the summary), a ✕ in the right gutter does
// that.

/** A block token's markdown source, ready to be quoted. */
export function quoteSource(raw) {
  if (typeof raw !== "string") return "";
  const lines = raw.replace(/\s+$/, "").split("\n");
  while (lines.length && !lines[0].trim()) lines.shift();
  if (!lines.length) return "";
  // A nested list item keeps its indent; quoted alone it would read as code.
  const indent = /^[ \t]*/.exec(lines[0])[0];
  return lines.map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l.trimStart())).join("\n");
}

/** Give each top-level heading a `quoteRaw`: the source of its whole
 *  section, up to the next heading of the same or a higher level. Quoting a
 *  heading then quotes what it heads, so a reply to "## 2. Which region?"
 *  carries the question's context, not just its title. Mutates `tokens`
 *  (marked's top-level block tokens) and returns them. */
export function markHeadingSections(tokens) {
  tokens.forEach((t, i) => {
    if (t.type !== "heading") return;
    let raw = t.raw;
    for (let j = i + 1; j < tokens.length; j++) {
      const next = tokens[j];
      if (next.type === "heading" && next.depth <= t.depth) break;
      raw += next.raw;
    }
    t.quoteRaw = raw;
  });
  return tokens;
}

/** `existing` (the message box) with `text` appended as a blockquote and a
 *  blank line after it for the reply. */
export function appendQuote(existing, text) {
  const quote = text.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n");
  const head = (existing || "").replace(/\s+$/, "");
  return `${head ? `${head}\n\n` : ""}${quote}\n\n`;
}

/** Selected text with the renderer's hard line wraps undone. */
export function unwrapSelection(text) {
  return text.trim().split(/\n\s*\n/).map((p) => p.replace(/\s*\n\s*/g, " ")).join("\n\n");
}

/** The quotable block whose text is under the pointer, if any. A block
 *  element is as wide as its row, so one in a flow-layout message also has to
 *  be hit within the width its text takes up. */
export function quotableUnder(target, x, rowSelector = ".pi-row-assistant") {
  const el = target?.closest?.("[data-quote]");
  if (!el || !el.closest(rowSelector)) return null;
  const range = document.createRange();
  range.selectNodeContents(el);
  const text = range.getBoundingClientRect?.();
  return text?.width && x > text.right + 4 ? null : el;
}

const DEFAULT_CLICK_DELAY_MS = 250;
const STORAGE_KEY = "pirouette-double-click-gaps";

/** How long a click on a block waits before quoting it, in case it is the
 *  first half of a double-click. Browsers don't expose the system's
 *  double-click time, so this learns the user's: it keeps the gap (first
 *  click → second press) of their last ten double-clicks anywhere on the
 *  page, and waits a little longer than the slowest of them. */
export function createDoubleClickTiming(storage) {
  let gaps = [];
  try {
    const saved = JSON.parse(storage?.getItem(STORAGE_KEY) || "[]");
    if (Array.isArray(saved)) gaps = saved.filter((n) => Number.isFinite(n) && n > 0).slice(-10);
  } catch { /* unreadable storage: start over */ }
  return {
    record(ms) {
      if (!(ms > 0 && ms < 1000)) return;
      gaps = [...gaps, Math.round(ms)].slice(-10);
      try { storage?.setItem(STORAGE_KEY, JSON.stringify(gaps)); } catch { /* private mode */ }
    },
    gaps: () => [...gaps],
    delay() {
      if (gaps.length < 3) return DEFAULT_CLICK_DELAY_MS;
      return Math.min(400, Math.max(80, Math.round(Math.max(...gaps) * 1.25) + 20));
    },
    describe() {
      if (!gaps.length) {
        return `No double-clicks measured yet. Double-click a few words anywhere on the page and run this again.\n\nA click on a block waits ${this.delay()} ms before quoting it.`;
      }
      const need = gaps.length < 3 ? ` (the default; it adapts after ${3 - gaps.length} more)` : "";
      return `Your last ${gaps.length} double-click${gaps.length === 1 ? "" : "s"}: ${gaps.join(", ")} ms between the first click and the second press (slowest ${Math.max(...gaps)} ms).\n\nA click on a block waits ${this.delay()} ms before quoting it${need}.`;
    },
  };
}

const REMOVE_ICON =
  '<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';

const ICON =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 3.5 2.5 7.5l4 4"/><path d="M2.5 7.5h6a5 5 0 0 1 5 5"/></svg>';

/** @param {HTMLElement} $messages  the scrolling container (the transcript,
 *    or the needs panel's body)
 *  @param {(text: string) => void} onQuote
 *  @param {{ storage?: Storage, rowSelector?: string, id?: string,
 *    timing?: ReturnType<typeof createDoubleClickTiming>,
 *    onRemove?: (text: string, el: HTMLElement) => void }} [opts]
 *    `rowSelector` names the element whose left padding is the button's
 *    gutter; pass `timing` from an earlier install to share it, so a
 *    double-click is only measured once. With `onRemove`, a second button
 *    in the block's right gutter (`${id}-remove`) passes it the block.
 *  @returns {{ timing: ReturnType<typeof createDoubleClickTiming> }} */
export function installQuoteReply(
  $messages,
  onQuote,
  { storage, rowSelector = ".pi-row-assistant", id = "quote-reply-btn", timing: shared, onRemove } = {},
) {
  const timing = shared ?? createDoubleClickTiming(storage);
  const btn = document.createElement("button");
  btn.type = "button";
  btn.id = id;
  btn.className = "quote-reply-btn hidden";
  btn.title = "Quote in your reply (quotes just the selection, if you've selected text in it). Clicking the text itself also quotes it.";
  btn.setAttribute("aria-label", "Quote in your reply");
  btn.innerHTML = ICON;
  document.body.appendChild(btn);

  let removeBtn = null;
  if (onRemove) {
    removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.id = `${id}-remove`;
    removeBtn.className = "quote-reply-btn quote-remove-btn hidden";
    removeBtn.title = "Remove this from the summary (deletes it from the agent's file)";
    removeBtn.setAttribute("aria-label", "Remove from the summary");
    removeBtn.innerHTML = REMOVE_ICON;
    document.body.appendChild(removeBtn);
  }
  const buttons = removeBtn ? [btn, removeBtn] : [btn];
  const onButton = (node) => !!node && buttons.some((b) => b === node || b.contains(node));

  let current = null;
  let pointer = null;

  function hide() {
    current?.classList.remove("quote-target");
    current = null;
    for (const b of buttons) b.classList.add("hidden");
  }

  function update() {
    const under = pointer && document.elementFromPoint(pointer.x, pointer.y);
    if (onButton(under)) return;
    let el = pointer && $messages.contains(under) ? quotableUnder(under, pointer.x, rowSelector) : null;
    // On the way from the text to a button the pointer crosses the gutter
    // (and, to the remove button, the blank right of the text).
    if (!el && current?.isConnected && $messages.contains(under)) {
      const r = current.getBoundingClientRect();
      if (pointer.y >= r.top && pointer.y < r.bottom && (pointer.x < r.left || removeBtn)) el = current;
    }
    if (!el) return hide();
    const row = el.closest(rowSelector);
    if (el !== current) {
      hide();
      current = el;
      el.classList.add("quote-target");
    }
    const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || 20;
    const rowLeft = row.getBoundingClientRect().left;
    btn.style.left = `${rowLeft}px`;
    btn.style.top = `${el.getBoundingClientRect().top}px`;
    btn.style.height = `${lineHeight}px`;
    btn.classList.remove("hidden");
    if (removeBtn) {
      const r = el.getBoundingClientRect();
      removeBtn.style.left = `${r.right}px`;
      removeBtn.style.top = `${r.top}px`;
      removeBtn.style.height = `${lineHeight}px`;
      removeBtn.classList.remove("hidden");
    }
  }

  $messages.addEventListener("mousemove", (e) => {
    pointer = { x: e.clientX, y: e.clientY };
    update();
  });
  // The transcript moves under a still pointer when it scrolls or re-renders.
  $messages.addEventListener("scroll", update, { passive: true });
  $messages.addEventListener("mouseleave", (e) => {
    if (!onButton(e.relatedTarget)) hide();
  });
  for (const b of buttons) {
    b.addEventListener("mouseleave", (e) => {
      if (!$messages.contains(e.relatedTarget) && !onButton(e.relatedTarget)) hide();
    });
  }

  // A click on the text quotes its block. Not the click that ends a drag
  // selection, nor the first of a double-click (which selects a word), so
  // the quote waits to see whether a second press follows.
  let pending = 0;
  let firstClickAt = 0;
  document.addEventListener("click", (e) => {
    if (e.detail === 1) firstClickAt = e.timeStamp;
  }, true);
  document.addEventListener("mousedown", (e) => {
    if (e.detail !== 2) return;
    clearTimeout(pending);
    if (firstClickAt && !shared) timing.record(e.timeStamp - firstClickAt);
  }, true);
  $messages.addEventListener("click", (e) => {
    clearTimeout(pending);
    if (e.detail > 1 || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (e.target.closest("a, button, img, summary, [data-toggle]")) return;
    const el = quotableUnder(e.target, e.clientX, rowSelector);
    if (!el || !$messages.contains(el)) return;
    if (!window.getSelection?.()?.isCollapsed) return;
    const text = el.getAttribute("data-quote");
    pending = setTimeout(() => {
      if (text && window.getSelection?.()?.isCollapsed !== false) onQuote(text);
    }, timing.delay());
  });
  // Keep the text selection (and the message box's focus) through the click.
  btn.addEventListener("mousedown", (e) => e.preventDefault());
  btn.addEventListener("click", () => {
    // A re-render may have replaced the block since the pointer last moved.
    if (current && !current.isConnected) update();
    if (!current) return;
    const sel = window.getSelection?.();
    const selected =
      sel && !sel.isCollapsed && current.contains(sel.anchorNode) && current.contains(sel.focusNode)
        ? unwrapSelection(sel.toString())
        : "";
    const text = selected || current.getAttribute("data-quote");
    if (text) onQuote(text);
  });
  removeBtn?.addEventListener("mousedown", (e) => e.preventDefault());
  removeBtn?.addEventListener("click", () => {
    if (current && !current.isConnected) update();
    const el = current;
    const text = el?.getAttribute("data-quote");
    if (!text) return;
    hide();
    onRemove(text, el);
  });
  return { timing };
}
