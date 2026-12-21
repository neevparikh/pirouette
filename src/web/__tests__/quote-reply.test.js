// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderMessageMarkdown } from "../message-markdown.js";
import { appendQuote, createDoubleClickTiming, installQuoteReply, quoteSource, unwrapSelection } from "../quote-reply.js";

/** Rendered assistant message → [visible text, quoted source] per block. */
function blocks(markdown, widthCols = 40) {
  const div = document.createElement("div");
  div.innerHTML = renderMessageMarkdown(markdown, { widthCols, quotable: true });
  return [...div.querySelectorAll("[data-quote]")].map((el) => [el.textContent, el.getAttribute("data-quote")]);
}

describe("quotable blocks", () => {
  it("wraps each top-level block's lines and carries its markdown source", () => {
    const got = blocks("Title\n\nSome **bold** text that is long enough to wrap onto a second line.\n\n```js\nlet a = 1;\n```\n\n> said\n\n| a | b |\n|---|---|\n| 1 | 2 |");
    expect(got.map(([, q]) => q)).toEqual([
      "Title",
      "Some **bold** text that is long enough to wrap onto a second line.",
      "```js\nlet a = 1;\n```",
      "> said",
      "| a | b |\n|---|---|\n| 1 | 2 |",
    ]);
    // The wrapped paragraph is one block; the blank line after it is not in it.
    expect(got[1][0]).toBe("Some bold text that is long enough to\nwrap onto a second line.");
  });

  it.each([["terminal", 40], ["flow", undefined]])(
    "quotes a heading with its section, up to the next heading at its level (%s layout)",
    (_layout, widthCols) => {
      const md = "## One\n\nWhy one.\n\n### Detail\n\nMore.\n\n## Two\n\nWhy two.";
      const quotes = blocks(md, widthCols).map(([, q]) => q);
      expect(quotes).toContain("## One\n\nWhy one.\n\n### Detail\n\nMore.");
      expect(quotes).toContain("### Detail\n\nMore.");
      expect(quotes).toContain("## Two\n\nWhy two.");
      expect(quotes).toContain("Why one.");
    },
  );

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
  const rect = (top, bottom, left = 30) => () => ({ top, bottom, left, height: bottom - top });
  const DELAY = 250;
  let messages, onQuote, btn, outer, inner, row, timing;

  beforeEach(() => {
    document.body.innerHTML =
      '<div id="m"><div class="pi-row-assistant"><span data-quote="- outer\n  - inner">outer <span data-quote="- inner">inner</span></span></div><div class="pi-row-user"><span data-quote="mine">mine</span></div></div>';
    messages = document.getElementById("m");
    row = messages.firstChild;
    [outer, inner] = row.querySelectorAll("[data-quote]");
    outer.getBoundingClientRect = rect(100, 140);
    inner.getBoundingClientRect = rect(120, 140);
    row.getBoundingClientRect = rect(90, 150, 14);
    onQuote = vi.fn();
    ({ timing } = installQuoteReply(messages, onQuote));
    btn = document.getElementById("quote-reply-btn");
  });

  function hover(el, y, x = 50) {
    document.elementFromPoint = () => el;
    messages.dispatchEvent(new MouseEvent("mousemove", { clientX: x, clientY: y }));
  }
  const shown = () => !btn.classList.contains("hidden");

  it("sits beside the block whose text is hovered and quotes it on click", () => {
    expect(shown()).toBe(false);
    hover(inner, 130);
    expect(shown()).toBe(true);
    expect(btn.style.top).toBe("120px");
    expect(btn.style.left).toBe("14px");
    expect(inner.classList.contains("quote-target")).toBe(true);
    btn.click();
    expect(onQuote).toHaveBeenCalledWith("- inner");

    hover(outer, 110);
    expect(inner.classList.contains("quote-target")).toBe(false);
    btn.click();
    expect(onQuote).toHaveBeenLastCalledWith("- outer\n  - inner");
  });

  it("hides over empty space and on rows that aren't the assistant's", () => {
    hover(inner, 130);
    hover(row, 130, 400); // right of the text, on the block's own line
    expect(shown()).toBe(false);
    hover(inner, 130);
    hover(messages.querySelector(".pi-row-user span"), 130);
    expect(shown()).toBe(false);
  });

  it("stays while the pointer crosses the gutter to the button", () => {
    hover(inner, 130);
    hover(row, 125, 20);
    expect(shown()).toBe(true);
    expect(inner.classList.contains("quote-target")).toBe(true);
    hover(row, 145, 20); // below the block
    expect(shown()).toBe(false);
  });

  it("ignores the part of a full-width block that is right of its text", () => {
    const createRange = document.createRange.bind(document);
    document.createRange = () => Object.assign(createRange(), { getBoundingClientRect: () => ({ width: 100, right: 130 }) });
    try {
      hover(inner, 130, 132);
      expect(shown()).toBe(true);
      hover(inner, 130, 300);
      expect(shown()).toBe(false);
    } finally {
      document.createRange = createRange;
    }
  });

  describe("clicking the text", () => {
    const click = (el, detail = 1) => el.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
    const press = (el, detail) => el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, detail }));
    beforeEach(() => {
      vi.useFakeTimers();
      window.getSelection().removeAllRanges();
    });
    afterEach(() => {
      window.getSelection().removeAllRanges();
      vi.useRealTimers();
    });

    it("quotes the block once a double-click hasn't followed", () => {
      click(inner);
      vi.advanceTimersByTime(DELAY - 1);
      expect(onQuote).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(onQuote).toHaveBeenCalledWith("- inner");
    });

    it("doesn't quote on a double-click, a drag selection, or a click off the text", () => {
      click(inner);
      press(inner, 2);
      vi.advanceTimersByTime(DELAY);
      click(messages.querySelector(".pi-row-user span"));
      click(row);
      vi.advanceTimersByTime(DELAY);

      const range = document.createRange();
      range.selectNodeContents(inner);
      window.getSelection().addRange(range);
      click(inner);
      vi.advanceTimersByTime(DELAY);
      expect(onQuote).not.toHaveBeenCalled();
    });

    it("learns the wait from the user's own double-clicks", () => {
      expect(timing.delay()).toBe(DELAY);
      for (const gap of [90, 120, 100]) {
        const first = new MouseEvent("click", { bubbles: true, detail: 1 });
        document.body.dispatchEvent(first);
        const second = new MouseEvent("mousedown", { bubbles: true, detail: 2 });
        Object.defineProperty(second, "timeStamp", { value: first.timeStamp + gap });
        document.body.dispatchEvent(second);
      }
      expect(timing.gaps()).toEqual([90, 120, 100]);
      expect(timing.delay()).toBe(170); // slowest × 1.25 + 20
      expect(timing.describe()).toContain("slowest 120 ms");
      click(inner);
      vi.advanceTimersByTime(170);
      expect(onQuote).toHaveBeenCalledOnce();
    });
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

describe("double-click timing", () => {
  it("keeps the last ten gaps across reloads and bounds the wait", () => {
    const store = new Map();
    const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
    const timing = createDoubleClickTiming(storage);
    for (let i = 0; i < 12; i++) timing.record(10 + i);
    timing.record(5000); // not a double-click
    expect(timing.gaps()).toEqual([12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
    expect(timing.delay()).toBe(80);
    const reloaded = createDoubleClickTiming(storage);
    reloaded.record(450);
    expect(reloaded.gaps()).toHaveLength(10);
    expect(reloaded.delay()).toBe(400);
  });
});
