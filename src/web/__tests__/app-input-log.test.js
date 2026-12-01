// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

let socket;
const agent = {
  id: "log-1", name: "log-1", projectName: "scratchpad", state: "running",
  model: "demo", createdAt: new Date().toISOString(), lastActivity: new Date().toISOString(),
  usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
};
const input = () => document.getElementById("message-input");
const broadcast = (envelope) => socket.onmessage({ data: JSON.stringify(envelope) });
const tick = () => new Promise((r) => setTimeout(r, 0));

function paste(target, text, { cancel = false } = {}) {
  const e = new Event("paste", { bubbles: true, cancelable: true });
  e.clipboardData = { types: ["text/plain"], items: [{ kind: "string" }], getData: () => text };
  // Capture, so it runs before the page's own paste handler.
  if (cancel) document.addEventListener("paste", (ev) => ev.preventDefault(), { once: true, capture: true });
  target.dispatchEvent(e);
}
function type(char) {
  input().value += char;
  input().dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: char }));
}

beforeAll(async () => {
  document.documentElement.innerHTML = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../index.html"), "utf8");
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {} }));
  vi.stubGlobal("WebSocket", class { constructor() { socket = this; } });
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    let data = {};
    if (url.endsWith("/messages")) data = { messages: [] };
    else if (url.endsWith("/stats")) data = { stats: null };
    else if (url === "/api/skills") data = { skills: [] };
    else if (url === "/api/commands") data = { commands: [] };
    else if (url === "/themes.json") data = [];
    return { ok: true, json: async () => data };
  }));
  localStorage.clear();
  await import("../app.js");
  broadcast({ kind: "projects_list", projects: [{ name: "scratchpad" }] });
  broadcast({ kind: "agents_list", agents: [agent] });
  document.querySelector(`[data-agent-id="${agent.id}"]`).click();
});

afterAll(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("/inputlog", () => {
  it("reports what reached the page, without its text, in the message box", async () => {
    input().focus();
    window.__pirouetteInput.length = 0;

    input().dispatchEvent(new KeyboardEvent("keydown", { key: "v", metaKey: true, bubbles: true }));
    paste(input(), "a secret transcript");
    paste(input(), "swallowed", { cancel: true });
    // A paste that missed the box is logged too, with where focus was.
    paste(document.body, "elsewhere");
    for (const c of "hey") type(c);
    // Other fields' edits are not.
    const other = document.createElement("input");
    document.body.append(other);
    other.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "zzzzzz" }));
    await tick();

    input().value = "/inputlog";
    input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(input().value).toContain("Input log at"));

    const lines = input().value.trimEnd().split("\n");
    expect(lines[1]).toMatch(/^vim=off browser=/);
    expect(lines.slice(2).map((l) => l.replace(/^\S+ /, "").replace(/ \(until \S+\)/, ""))).toEqual([
      "keydown target=#message-input untrusted=true key=Cmd+V agent=running",
      // The page inserts pasted text itself, hence prevented + its own input.
      "paste target=#message-input untrusted=true types=text/plain textLen=19 files=0 agent=running prevented=true",
      "input target=#message-input untrusted=true inputType=(none) agent=running",
      "paste target=#message-input untrusted=true types=text/plain textLen=9 files=0 agent=running prevented=true",
      "paste target=body untrusted=true types=text/plain textLen=9 files=0 focus=#message-input agent=running",
      "input typing x3 target=#message-input untrusted=true",
    ]);
    expect(input().value).not.toMatch(/secret|swallowed|elsewhere|zzzzzz/);
    // Ready for a note underneath.
    expect(input().value.endsWith("\n\n")).toBe(true);
    expect(document.activeElement).toBe(input());
  });
});
