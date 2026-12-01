import { describe, expect, it } from "vitest";
import { createInputLog, describeInputEvent, formatInputLog } from "../input-log.js";

const box = { id: "message-input", tagName: "TEXTAREA" };

function clipboard(text, fileCount = 0) {
  return {
    types: [...(text ? ["text/plain"] : []), ...(fileCount ? ["Files"] : [])],
    getData: (type) => (type === "text/plain" ? text : ""),
    items: [
      ...(text ? [{ kind: "string" }] : []),
      ...Array.from({ length: fileCount }, () => ({ kind: "file" })),
    ],
  };
}

describe("describeInputEvent", () => {
  it("names a key only when it is a Cmd/Ctrl chord", () => {
    expect(describeInputEvent({ type: "keydown", key: "v", metaKey: true, target: box })).toEqual({
      type: "keydown",
      target: "#message-input",
      key: "Cmd+V",
    });
    expect(describeInputEvent({ type: "keydown", key: "Enter", ctrlKey: true, shiftKey: true, target: box }).key).toBe(
      "Ctrl+Shift+Enter",
    );
    // Typed text, and a modifier on its way down, are not logged.
    expect(describeInputEvent({ type: "keydown", key: "p", target: box })).toBeNull();
    expect(describeInputEvent({ type: "keydown", key: "P", shiftKey: true, target: box })).toBeNull();
    expect(describeInputEvent({ type: "keydown", key: "Meta", metaKey: true, target: box })).toBeNull();
  });

  it("records what a paste carried, not what it said", () => {
    const entry = describeInputEvent({ type: "paste", target: box, clipboardData: clipboard("hunter2", 1) });
    expect(entry).toEqual({
      type: "paste",
      target: "#message-input",
      types: ["text/plain", "Files"],
      textLen: 7,
      files: 1,
    });
    expect(JSON.stringify(entry)).not.toContain("hunter2");
    expect(describeInputEvent({ type: "paste", target: box, clipboardData: clipboard("") })).toMatchObject({
      types: [],
      textLen: 0,
      files: 0,
    });
  });

  it("tells typing from text inserted in one go", () => {
    const typed = describeInputEvent({ type: "input", inputType: "insertText", data: "a", target: box });
    expect(typed).toEqual({ type: "input", target: "#message-input", typing: true });
    expect(describeInputEvent({ type: "input", inputType: "deleteContentBackward", data: null, target: box }).typing).toBe(true);

    expect(describeInputEvent({ type: "beforeinput", inputType: "insertText", data: "a", target: box })).toBeNull();
    expect(describeInputEvent({ type: "beforeinput", inputType: "insertFromPaste", data: null, target: box })).not.toBeNull();

    const dictated = describeInputEvent({ type: "input", inputType: "insertText", data: "hello there", target: box });
    expect(dictated).toEqual({ type: "input", target: "#message-input", inputType: "insertText", dataLen: 11 });
    const pasted = describeInputEvent({ type: "input", inputType: "insertFromPaste", data: null, target: box });
    expect(pasted.typing).toBeUndefined();
    // An edit with no inputType (a value set from outside) still shows up.
    expect(describeInputEvent({ type: "input", target: box }).inputType).toBe("(none)");
  });

  it("flags script-dispatched events and labels non-element targets", () => {
    expect(describeInputEvent({ type: "blur", target: {}, isTrusted: true })).toEqual({ type: "blur", target: "window" });
    expect(describeInputEvent({ type: "focus", target: { tagName: "BODY" }, isTrusted: false })).toEqual({
      type: "focus",
      target: "body",
      untrusted: true,
    });
    expect(describeInputEvent({ type: "click", target: box })).toBeNull();
  });
});

describe("createInputLog", () => {
  it("folds a run of typing into one counted entry", () => {
    let t = 1000;
    const log = createInputLog({ now: () => t });
    const key = () => describeInputEvent({ type: "input", inputType: "insertText", data: "x", target: box });
    log.record(key());
    t = 1100;
    log.record(key());
    t = 1200;
    log.record(key());
    expect(log.entries).toHaveLength(1);
    expect(log.entries[0]).toMatchObject({ at: 1000, until: 1200, count: 3 });

    // Anything else ends the run; typing after it starts a new one.
    log.record(describeInputEvent({ type: "paste", target: box, clipboardData: clipboard("abc") }), { agent: "idle" });
    log.record(key());
    expect(log.entries.map((e) => e.type)).toEqual(["input", "paste", "input"]);
    expect(log.entries[1].agent).toBe("idle");
    expect(log.entries[2].count).toBe(1);
  });

  it("drops the oldest past the limit", () => {
    const log = createInputLog({ limit: 3, now: () => 0 });
    for (const n of [1, 2, 3]) log.record({ type: "stall", ms: n });
    expect(log.entries.map((e) => e.ms)).toEqual([1, 2, 3]);
  });

  it("returns the stored entry so the caller can add to it", () => {
    const log = createInputLog({ now: () => 0 });
    const stored = log.record({ type: "paste", target: "#message-input" });
    stored.prevented = true;
    expect(log.entries[0].prevented).toBe(true);
  });
});

describe("formatInputLog", () => {
  it("writes one line per entry, leaving out empty fields", () => {
    const at = new Date(2026, 0, 2, 3, 4, 5, 6).getTime();
    const text = formatInputLog(
      [
        { at, type: "keydown", target: "#message-input", key: "Cmd+V", agent: "running" },
        { at: at + 10, type: "paste", target: "#message-input", types: ["text/plain"], textLen: 42, files: 0, prevented: true, agent: null },
        { at: at + 20, until: at + 900, type: "input", target: "#message-input", typing: true, count: 9 },
        { at: at + 1000, type: "paste", target: "body", types: [], textLen: 0, files: 0 },
      ],
      { vim: "off", browser: undefined },
      at + 2000,
    );
    expect(text.split("\n")).toEqual([
      "Input log at 03:04:07.006 (4 entries, oldest first; no text content is recorded)",
      "vim=off",
      "03:04:05.006 keydown target=#message-input key=Cmd+V agent=running",
      "03:04:05.016 paste target=#message-input types=text/plain textLen=42 files=0 prevented=true",
      "03:04:05.026 input typing x9 (until 03:04:05.906) target=#message-input",
      "03:04:06.006 paste target=body textLen=0 files=0",
    ]);
  });

  it("says so when nothing was recorded", () => {
    expect(formatInputLog([], {}, 0).split("\n")[1]).toBe("(nothing recorded)");
  });
});
