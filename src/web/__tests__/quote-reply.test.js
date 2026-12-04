// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderMessageMarkdown } from "../message-markdown.js";
import { appendQuote, CLICK_DELAY_MS, installQuoteReply, quotableAt, quoteSource, unwrapSelection } from "../quote-reply.js";

/** Rendered assistant message → [visible text, quoted source] per block. */
function blocks(markdown, widthCols = 40) {
  const div = document.createElement("div");
  div.innerHTML = renderMessageMarkdown(markdown, { widthCols, quotable: true });
  return [...div.querySelectorAll("[data-quote]")].map((el) => [el.textContent, el.getAttribute("data-quote")]);
}

describe("quotable blocks", () => {
  it("wraps each top-level block's lines and carries its markdown source", () => {
    const got = blocks("# Title\n\nSome **bold** text that is long enough to wrap onto a second line.\n\n```js\nlet a = 1;\n```\n\n> said\n\n| a | b |\n|---|---|\n| 1 | 2 |");
    expect(got.map(([, q]) => q)).toEqual([
      "# Title",
      "Some **bold** text that is long enough to wrap onto a second line.",
      "```js\nlet a = 1;\n```",
      "> said",
      "| a | b |\n|---|---|\n| 1 | 2 |",
    ]);
    // The wrapped paragraph is one block; the blank line after it is not in it.
    expect(got[1][0]).toBe("Some bold text that is long enough to\nwrap onto a second line.");
  });

  it("quotes a list an item at a time, nested items inside their parent", () => {
    const got = blocks("- one\n- two\n  - inner \"q\" <b>\n- three");
    expect(got).toEqual([
      ["- one", "- one"],
      ["- two\n  - inner \"q\" <b>", "- two\n  - inner \"q\" <b>"],
      ["  - inner \"q\" <b>", "- inner \"q\" <b>"],
      ["- three", "- three"],
    ]);
  });

  it("leaves the rendered text unchanged", () => {
    const md = "para\n\n1. a\n2. b\n\n   - c\n\ntail";
    const plain = document.createElement("div");
    plain.innerHTML = renderMessageMarkdown(md, { widthCols: 40 });
    const quotable = document.createElement("div");
    quotable.innerHTML = renderMessageMarkdown(md, { widthCols: 40, quotable: true });
    expect(plain.querySelector("[data-quote]")).toBeNull();
    expect(quotable.textContent).toBe(plain.textContent);
  });

  it("stamps the elements of a math (flow layout) message", () => {
    const got = blocks("Let $x = 1$.\n\n- first\n  - nested\n- second\n\n$$\ny\n$$");
    expect(got.map(([, q]) => q)).toEqual(["Let $x = 1$.", "- first\n  - nested", "- nested", "- second", "$$\ny\n$$"]);
  });
});

describe("quote text", () => {
  it("drops a nested block's indent and trailing blank lines", () => {
    expect(quoteSource("  - a\n    b\n\n")).toBe("- a\n  b");
  });

  it("appends a blockquote after what is already typed", () => {
    expect(appendQuote("", "one\n\ntwo")).toBe("> one\n>\n> two\n\n");
    expect(appendQuote("> one\n\nagreed\n", "three")).toBe("> one\n\nagreed\n\n> three\n\n");
  });

  it("undoes hard wraps in a selection but keeps paragraph breaks", () => {
    expect(unwrapSelection("wrapped\n  line\n\nnext ")).toBe("wrapped line\n\nnext");
  });
});

describe("the reply button", () => {
  const rect = (top, bottom) => () => ({ top, bottom, left: 30, height: bottom - top });
  let messages, onQuote, btn, outer, inner;

  beforeEach(() => {
    document.body.innerHTML =
      '<div id="m"><div class="pi-row-assistant"><span data-quote="- outer\n  - inner">outer <span data-quote="- inner">inner</span></span></div><div class="pi-row-user"><span data-quote="mine">mine</span></div></div>';
    messages = document.getElementById("m");
    [outer, inner] = messages.querySelectorAll(".pi-row-assistant [data-quote]");
    outer.getBoundingClientRect = rect(100, 140);
    inner.getBoundingClientRect = rect(120, 140);
    messages.firstChild.getBoundingClientRect = rect(90, 150);
    onQuote = vi.fn();
    installQuoteReply(messages, onQuote);
    btn = document.getElementById("quote-reply-btn");
  });

  function hover(el, y) {
    document.elementFromPoint = () => el;
    messages.dispatchEvent(new MouseEvent("mousemove", { clientX: 50, clientY: y }));
  }

  it("picks the innermost block on the pointer's line", () => {
    expect(quotableAt(messages.firstChild, 110)).toBe(outer);
    expect(quotableAt(messages.firstChild, 130)).toBe(inner);
    expect(quotableAt(messages.firstChild, 145)).toBeNull();
  });

  it("sits beside the hovered block and quotes it on click", () => {
    expect(btn.classList.contains("hidden")).toBe(true);
    hover(inner, 130);
    expect(btn.classList.contains("hidden")).toBe(false);
    expect(btn.style.top).toBe("120px");
    btn.click();
    expect(onQuote).toHaveBeenCalledWith("- inner");

    // From the row's padding, on a line only the outer item covers.
    hover(messages.firstChild, 110);
    btn.click();
    expect(onQuote).toHaveBeenLastCalledWith("- outer\n  - inner");
  });

  it("hides between blocks and on rows that aren't the assistant's", () => {
    hover(inner, 130);
    hover(messages.firstChild, 145);
    expect(btn.classList.contains("hidden")).toBe(true);
    hover(inner, 130);
    hover(messages.querySelector(".pi-row-user span"), 130);
    expect(btn.classList.contains("hidden")).toBe(true);
  });

  it("quotes a block when its text is clicked, but not on a double-click or a drag selection", () => {
    vi.useFakeTimers();
    try {
      const click = (el, detail = 1) => el.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
      window.getSelection().removeAllRanges();
      click(inner);
      expect(onQuote).not.toHaveBeenCalled();
      vi.advanceTimersByTime(CLICK_DELAY_MS);
      expect(onQuote).toHaveBeenCalledWith("- inner");

      onQuote.mockClear();
      click(inner);
      click(inner, 2);
      click(messages.querySelector(".pi-row-user span"));
      click(messages.firstChild);
      vi.advanceTimersByTime(CLICK_DELAY_MS);
      expect(onQuote).not.toHaveBeenCalled();

      const range = document.createRange();
      range.selectNodeContents(inner);
      window.getSelection().addRange(range);
      click(inner);
      vi.advanceTimersByTime(CLICK_DELAY_MS);
      expect(onQuote).not.toHaveBeenCalled();
    } finally {
      window.getSelection().removeAllRanges();
      vi.useRealTimers();
    }
  });

  it("quotes only the selection when text in the block is selected", () => {
    hover(outer, 110);
    const range = document.createRange();
    range.setStart(outer.firstChild, 0);
    range.setEnd(outer.firstChild, 3);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    btn.click();
    expect(onQuote).toHaveBeenCalledWith("out");
  });
});
