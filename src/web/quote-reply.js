// Reply to one part of an assistant message. The markdown renderers stamp
// each paragraph, list item, code block, table, … with its markdown source
// in `data-quote`; hovering one tints it and shows a reply button in the
// row's left gutter, and clicking the block or the button appends that
// source to the message box as a `> ` blockquote.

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

/** The innermost quotable block in `row` on the pointer's line. Chosen by
 *  height, not by hit-testing: a block's box includes the space right of a
 *  short line and the pointer may be in the gutter, on the button. */
export function quotableAt(row, clientY) {
  let best = null;
  let bestHeight = Infinity;
  for (const el of row.querySelectorAll("[data-quote]")) {
    const r = el.getBoundingClientRect();
    if (clientY < r.top || clientY >= r.bottom) continue;
    if (r.height < bestHeight) {
      best = el;
      bestHeight = r.height;
    }
  }
  return best;
}

export const CLICK_DELAY_MS = 250;

const ICON =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 3.5 2.5 7.5l4 4"/><path d="M2.5 7.5h6a5 5 0 0 1 5 5"/></svg>';

/** @param {HTMLElement} $messages  the scrolling transcript
 *  @param {(text: string) => void} onQuote */
export function installQuoteReply($messages, onQuote) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.id = "quote-reply-btn";
  btn.className = "hidden";
  btn.title = "Quote in your reply (quotes just the selection, if you've selected text in it). Clicking the text itself also quotes it.";
  btn.setAttribute("aria-label", "Quote in your reply");
  btn.innerHTML = ICON;
  document.body.appendChild(btn);

  let current = null;
  let pointer = null;

  function hide() {
    current?.classList.remove("quote-target");
    current = null;
    btn.classList.add("hidden");
  }

  function update() {
    const under = pointer && document.elementFromPoint(pointer.x, pointer.y);
    if (under === btn || btn.contains(under)) return;
    const row = under?.closest?.(".pi-row-assistant");
    const el = row && $messages.contains(row) ? quotableAt(row, pointer.y) : null;
    if (!el) return hide();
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
  }

  $messages.addEventListener("mousemove", (e) => {
    pointer = { x: e.clientX, y: e.clientY };
    update();
  });
  // The transcript moves under a still pointer when it scrolls or re-renders.
  $messages.addEventListener("scroll", update, { passive: true });
  $messages.addEventListener("mouseleave", (e) => {
    if (e.relatedTarget !== btn && !btn.contains(e.relatedTarget)) hide();
  });
  btn.addEventListener("mouseleave", (e) => {
    if (!$messages.contains(e.relatedTarget)) hide();
  });

  // A click on the text quotes its block. Not the click that ends a drag
  // selection, nor the first of a double-click (which selects a word), so
  // the quote waits out the double-click interval.
  let pending = 0;
  $messages.addEventListener("click", (e) => {
    clearTimeout(pending);
    if (e.detail > 1 || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (e.target.closest("a, button, img, summary, [data-toggle]")) return;
    const el = e.target.closest("[data-quote]");
    if (!el || !el.closest(".pi-row-assistant") || !$messages.contains(el)) return;
    if (!window.getSelection?.()?.isCollapsed) return;
    const text = el.getAttribute("data-quote");
    pending = setTimeout(() => {
      if (text && window.getSelection?.()?.isCollapsed !== false) onQuote(text);
    }, CLICK_DELAY_MS);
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
}
