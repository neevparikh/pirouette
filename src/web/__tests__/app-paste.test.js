// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const input = () => document.getElementById("message-input");

/** A paste the browser would not complete on its own: jsdom has no default
 *  paste, like Chrome when its second clipboard read comes back empty. */
function paste(text, { items } = {}) {
  const e = new Event("paste", { bubbles: true, cancelable: true });
  e.clipboardData = {
    types: ["text/plain"],
    items: items ?? [{ kind: "string" }],
    getData: (type) => (type === "text/plain" ? text : ""),
  };
  input().dispatchEvent(e);
  return e;
}

beforeAll(async () => {
  document.documentElement.innerHTML = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../index.html"), "utf8");
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {} }));
  vi.stubGlobal("WebSocket", class {});
  vi.stubGlobal("fetch", vi.fn(async (url) => ({ ok: true, json: async () => (url === "/themes.json" ? [] : {}) })));
  localStorage.clear();
  await import("../app.js");
});

beforeEach(() => {
  input().value = "";
  input().readOnly = false;
  input().focus();
});

afterAll(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("pasting text into the message box", () => {
  it("inserts the text the paste event carries, at the caret, itself", () => {
    input().value = "say  now";
    input().setSelectionRange(4, 4);
    const onInput = vi.fn();
    input().addEventListener("input", onInput, { once: true });

    const e = paste("hello there");

    expect(e.defaultPrevented).toBe(true);
    expect(input().value).toBe("say hello there now");
    expect(input().selectionStart).toBe(15);
    // The popups and the box's height follow `input`.
    expect(onInput).toHaveBeenCalledOnce();
  });

  it("replaces the selection", () => {
    input().value = "one two three";
    input().setSelectionRange(4, 7);
    paste("2");
    expect(input().value).toBe("one 2 three");
  });

  it("normalises line endings, as the browser's own paste does", () => {
    paste("one\r\ntwo\rthree\nfour");
    expect(input().value).toBe("one\ntwo\nthree\nfour");
  });

  it("prefers execCommand, which keeps the paste undoable", () => {
    document.execCommand = vi.fn(() => true);
    try {
      const e = paste("hello");
      expect(document.execCommand).toHaveBeenCalledWith("insertText", false, "hello");
      expect(e.defaultPrevented).toBe(true);
      // execCommand did the insertion (here: a stub), not the fallback.
      expect(input().value).toBe("");
    } finally {
      delete document.execCommand;
    }
  });

  it("leaves an empty paste, a claimed paste, and a read-only box alone", () => {
    expect(paste("").defaultPrevented).toBe(false);
    document.addEventListener("paste", (ev) => ev.preventDefault(), { once: true, capture: true });
    paste("claimed");
    expect(input().value).toBe("");
    input().readOnly = true;
    expect(paste("hello").defaultPrevented).toBe(false);
    expect(input().value).toBe("");
  });
});
