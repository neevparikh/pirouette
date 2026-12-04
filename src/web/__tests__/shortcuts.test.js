// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { adjacent, createPassageCursor, shortcutAction } from "../shortcuts.js";

const key = (code, mods = {}) => ({ code, ...mods });

describe("shortcutAction", () => {
  it("maps Alt chords by physical key, wherever focus is", () => {
    const cases = {
      ArrowUp: "passage-prev", KeyK: "passage-prev", ArrowDown: "passage-next", KeyJ: "passage-next",
      Enter: "quote", KeyR: "quote", BracketLeft: "chat-prev", BracketRight: "chat-next",
    };
    for (const [code, action] of Object.entries(cases)) {
      expect(shortcutAction(key(code, { altKey: true }), { typing: true })).toBe(action);
      expect(shortcutAction(key(code, { altKey: true }))).toBe(action);
    }
  });

  it("uses Shift for the bigger step", () => {
    const alt = (code) => shortcutAction(key(code, { altKey: true, shiftKey: true }), { typing: true });
    expect(alt("ArrowUp")).toBe("message-prev");
    expect(alt("KeyJ")).toBe("message-next");
    expect(alt("BracketLeft")).toBe("project-prev");
    expect(alt("BracketRight")).toBe("project-next");
    expect(alt("Enter")).toBeNull();
    expect(alt("KeyA")).toBe("archive");
    expect(shortcutAction(key("KeyA", { altKey: true }), { typing: true })).toBeNull();
    expect(shortcutAction(key("KeyA", { shiftKey: true }))).toBe("archive");
    expect(shortcutAction(key("KeyA", { shiftKey: true }), { typing: true })).toBeNull();
  });

  it("leaves plain typing, Cmd/Ctrl chords, AltGr and IME input alone", () => {
    expect(shortcutAction(key("KeyJ"), { typing: true })).toBeNull();
    expect(shortcutAction(key("Enter"), { typing: true })).toBeNull();
    expect(shortcutAction(key("KeyR", { metaKey: true }))).toBeNull();
    expect(shortcutAction(key("KeyR", { ctrlKey: true }))).toBeNull();
    expect(shortcutAction(key("KeyJ", { altKey: true, ctrlKey: true }), { typing: true })).toBeNull();
    expect(shortcutAction(key("KeyJ", { altKey: true, isComposing: true }), { typing: true })).toBeNull();
    expect(shortcutAction(key("KeyX", { altKey: true }), { typing: true })).toBeNull();
  });

  it("needs no Alt outside a text field, except for keys that already mean something there", () => {
    expect(shortcutAction(key("KeyJ"))).toBe("passage-next");
    expect(shortcutAction(key("KeyK", { shiftKey: true }))).toBe("message-prev");
    expect(shortcutAction(key("BracketRight"))).toBe("chat-next");
    expect(shortcutAction(key("Enter"))).toBe("quote");
    expect(shortcutAction(key("KeyI"))).toBe("focus-input");
    expect(shortcutAction(key("Slash"))).toBe("focus-input");
    expect(shortcutAction(key("Slash", { shiftKey: true }))).toBe("help");
    // Arrows scroll; Enter presses the focused button.
    expect(shortcutAction(key("ArrowDown"))).toBeNull();
    expect(shortcutAction(key("Enter"), { onControl: true })).toBeNull();
    expect(shortcutAction(key("Enter", { altKey: true }), { onControl: true })).toBe("quote");
  });
});

describe("adjacent", () => {
  it("steps through a list and stops at the ends", () => {
    expect(adjacent(["a", "b", "c"], "b", 1)).toBe("c");
    expect(adjacent(["a", "b", "c"], "b", -1)).toBe("a");
    expect(adjacent(["a", "b", "c"], "c", 1)).toBeNull();
    expect(adjacent(["a", "b", "c"], "a", -1)).toBeNull();
  });

  it("starts from the near end when nothing is current", () => {
    expect(adjacent(["a", "b"], null, 1)).toBe("a");
    expect(adjacent(["a", "b"], "gone", -1)).toBe("b");
    expect(adjacent([], null, 1)).toBeNull();
  });
});

describe("passage cursor", () => {
  const ROWS = `
    <div class="pi-row-assistant" data-msg-key="msg:1"><span data-quote="a1">a1</span><span data-quote="a2">a2</span></div>
    <div class="pi-row-user" data-msg-key="msg:2"><span data-quote="mine">mine</span></div>
    <div class="pi-row-assistant" data-msg-key="tc:1">no passages</div>
    <div class="pi-row-assistant" data-msg-key="msg:3"><span data-quote="b1">b1</span><span data-quote="- b2\n  - b3">b2 <span data-quote="- b3">b3</span></span></div>`;
  let messages, cursor;
  const marked = () => [...messages.querySelectorAll(".kbd-target")].map((el) => el.getAttribute("data-quote"));

  beforeEach(() => {
    document.body.innerHTML = `<div id="m">${ROWS}</div>`;
    messages = document.getElementById("m");
    cursor = createPassageCursor(messages);
  });

  it("starts at the end going back, and at the top of the last message going forward", () => {
    expect(cursor.text()).toBe("");
    cursor.move(-1);
    expect(marked()).toEqual(["- b3"]);
    cursor.clear();
    expect(marked()).toEqual([]);
    cursor.move(1);
    expect(marked()).toEqual(["b1"]);
  });

  it("walks the agent's passages in order, across messages, and stops at the ends", () => {
    cursor.move(1);
    const seen = [cursor.text()];
    for (let i = 0; i < 3; i++) { cursor.move(1); seen.push(cursor.text()); }
    expect(seen).toEqual(["b1", "- b2\n  - b3", "- b3", "- b3"]);
    for (let i = 0; i < 5; i++) cursor.move(-1);
    expect(marked()).toEqual(["a1"]);
  });

  it("jumps a message at a time", () => {
    cursor.moveMessage(-1);
    expect(marked()).toEqual(["b1"]);
    cursor.move(1);
    cursor.moveMessage(-1);
    expect(marked()).toEqual(["b1"]);
    cursor.moveMessage(-1);
    expect(marked()).toEqual(["a1"]);
    cursor.moveMessage(-1);
    expect(marked()).toEqual(["a1"]);
    cursor.moveMessage(1);
    expect(marked()).toEqual(["b1"]);
  });

  it("survives a re-render of the message, and lets go when the passage changed", () => {
    cursor.move(-1);
    cursor.move(-1);
    expect(cursor.text()).toBe("- b2\n  - b3");
    const row = messages.querySelector('[data-msg-key="msg:3"]');
    const fresh = row.cloneNode(true);
    fresh.querySelector(".kbd-target").classList.remove("kbd-target");
    row.replaceWith(fresh);
    expect(marked()).toEqual([]);
    cursor.restore();
    expect(marked()).toEqual(["- b2\n  - b3"]);

    const edited = fresh.cloneNode(true);
    edited.innerHTML = '<span data-quote="b1">b1</span><span data-quote="other">other</span>';
    fresh.replaceWith(edited);
    expect(cursor.restore()).toBeNull();
    expect(cursor.text()).toBe("");
  });
});
