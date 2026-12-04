// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

let socket;
const mk = (id, projectName) => ({
  id, name: id, projectName, state: "idle",
  model: "demo", createdAt: new Date().toISOString(), lastActivity: new Date().toISOString(),
  usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
});
const agents = [mk("a-one", "alpha"), mk("a-two", "alpha"), mk("s-one", "scratchpad")];
const messages = () => document.getElementById("messages");
const input = () => document.getElementById("message-input");
const broadcast = (envelope) => socket.onmessage({ data: JSON.stringify(envelope) });
const highlighted = () => messages().querySelector(".kbd-target")?.getAttribute("data-quote") ?? null;
const openChat = () => decodeURIComponent(location.hash.replace(/^#\/?(agent\/)?/, ""));
/** Press a key with Alt held, from the message box. */
function alt(code, mods = {}) {
  const e = new KeyboardEvent("keydown", { code, altKey: true, bubbles: true, cancelable: true, ...mods });
  input().dispatchEvent(e);
  return e;
}

beforeAll(async () => {
  document.documentElement.innerHTML = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../index.html"), "utf8");
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {} }));
  vi.stubGlobal("WebSocket", class { constructor() { socket = this; } });
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    let data = {};
    if (url.endsWith("/messages")) {
      data = { messages: [
        { role: "user", content: "go", ts: 1 },
        { role: "assistant", content: "First point.\n\nSecond point.", ts: 2 },
      ] };
    } else if (url.endsWith("/stats")) data = { stats: null };
    else if (url === "/api/skills") data = { skills: [] };
    else if (url === "/api/commands") data = { commands: [] };
    else if (url === "/themes.json") data = [];
    return { ok: true, json: async () => data };
  }));
  localStorage.clear();
  await import("../app.js");
  broadcast({ kind: "projects_list", projects: [{ name: "scratchpad" }, { name: "alpha" }] });
  broadcast({ kind: "agents_list", agents });
  document.querySelector('[data-agent-id="a-one"]').click();
  await vi.waitFor(() => expect(messages().textContent).toContain("Second point."));
});

afterAll(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("keyboard shortcuts", () => {
  it("highlights passages and quotes the highlighted one, without leaving the message box", () => {
    input().focus();
    input().value = "draft";
    const e = alt("ArrowUp");
    expect(e.defaultPrevented).toBe(true);
    expect(highlighted()).toBe("Second point.");
    alt("KeyK");
    expect(highlighted()).toBe("First point.");
    alt("Enter");
    expect(input().value).toBe("draft\n\n> First point.\n\n");
    alt("ArrowDown");
    alt("KeyR");
    expect(input().value).toBe("draft\n\n> First point.\n\n> Second point.\n\n");
    expect(document.activeElement).toBe(input());
    input().value = "";
  });

  it("ignores the same keys typed into the message box without Alt", () => {
    const e = new KeyboardEvent("keydown", { code: "KeyK", key: "k", bubbles: true, cancelable: true });
    input().dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
    expect(highlighted()).toBe("Second point.");
  });

  it("clears the highlight on Escape when nothing is running", () => {
    input().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
    expect(highlighted()).toBeNull();
  });

  it("steps between chats in sidebar order and between projects", async () => {
    expect(openChat()).toContain("a-one");
    alt("BracketRight");
    expect(openChat()).toContain("a-two");
    alt("BracketRight");
    expect(openChat()).toContain("s-one");
    alt("BracketRight");
    expect(openChat()).toContain("s-one");
    alt("BracketLeft", { shiftKey: true });
    expect(openChat()).toContain("a-one");
    alt("BracketRight", { shiftKey: true });
    expect(openChat()).toContain("s-one");
    alt("BracketLeft");
    expect(openChat()).toContain("a-two");
  });

  it("archives the open chat and moves to the next one", async () => {
    expect(openChat()).toContain("a-two");
    alt("KeyA", { shiftKey: true });
    expect(openChat()).toContain("s-one");
    expect(document.querySelector('[data-agent-id="a-two"]')).toBeNull();
    expect(fetch).toHaveBeenCalledWith("/api/agents/a-two/archive", expect.objectContaining({ body: '{"archived":true}' }));
    // Last in the list: fall back to the one above.
    alt("KeyA", { shiftKey: true });
    expect(openChat()).toContain("a-one");
    // An archived chat that is showing comes back instead.
    document.getElementById("show-archived-btn").click();
    alt("BracketRight");
    expect(openChat()).toContain("a-two");
    alt("KeyA", { shiftKey: true });
    expect(fetch).toHaveBeenCalledWith("/api/agents/a-two/archive", expect.objectContaining({ body: '{"archived":false}' }));
    expect(openChat()).toContain("a-two");
    alt("BracketLeft");
    alt("BracketRight");
  });

  it("stands down while a picker is open", () => {
    document.getElementById("agent-view-btn").click();
    const e = alt("BracketLeft");
    expect(e.defaultPrevented).toBe(false);
    expect(openChat()).toContain("a-two");
    document.getElementById("agent-view-btn").click();
  });
});
