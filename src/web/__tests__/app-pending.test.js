// @vitest-environment jsdom
// A message sent while the agent is mid-turn: where it is drawn before and
// after the agent takes it.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const agent = {
  id: "busy", name: "busy", projectName: "scratchpad", state: "running", model: "demo-model",
  createdAt: new Date().toISOString(), lastActivity: new Date().toISOString(),
  usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
};
let socket;
let sendOk = true;

const broadcast = (envelope) => socket.onmessage({ data: JSON.stringify(envelope) });
const emit = (event) => broadcast({ kind: "agent_event", agentId: agent.id, event });
const input = () => document.getElementById("message-input");
const rows = () =>
  [...document.querySelectorAll("#messages [data-msg-key]")].map((el) => el.textContent.replace(/\s+/g, " ").trim());

async function send(text) {
  input().value = text;
  input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(input().value).toBe(""));
}

beforeAll(async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  document.documentElement.innerHTML = readFileSync(resolve(here, "../index.html"), "utf8");
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {} }));
  vi.stubGlobal("WebSocket", class {
    constructor() { socket = this; }
  });
  vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
    let data = {};
    if (opts.method === "POST" && url.endsWith("/message") && !sendOk) {
      return { ok: false, statusText: "nope", json: async () => ({}) };
    }
    if (url.endsWith("/messages")) data = { messages: [] };
    else if (url.endsWith("/stats")) data = { stats: null };
    else if (url === "/api/skills") data = { skills: [] };
    else if (url === "/api/commands") data = { commands: [] };
    else if (url === "/themes.json") data = [];
    return { ok: true, json: async () => data };
  }));
  await import("../app.js");
  broadcast({ kind: "projects_list", projects: [{ name: "scratchpad" }] });
  broadcast({ kind: "agents_list", agents: [agent] });
  document.querySelector(`[data-agent-id="${agent.id}"]`).click();
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a message sent mid-turn", () => {
  it("stays below the agent's work until the agent takes it, then sits where it did", async () => {
    emit({ type: "message_end", role: "user", text: "do X" });
    emit({ type: "message_start", role: "assistant" });
    emit({ type: "message_update", updateType: "text_delta", delta: "working on X" });

    await vi.waitFor(() => expect(rows().some((r) => r.includes("working on X"))).toBe(true));
    await send("also Y");
    await vi.waitFor(() => expect(rows().at(-1)).toContain("also Y"));

    emit({ type: "message_end", role: "assistant" });
    emit({ type: "message_start", role: "assistant" });
    emit({ type: "message_update", updateType: "text_delta", delta: "X is done" });
    emit({ type: "message_end", role: "assistant" });
    expect(rows().at(-1)).toContain("also Y");

    emit({ type: "message_end", role: "user", text: "also Y" });
    emit({ type: "message_start", role: "assistant" });
    emit({ type: "message_update", updateType: "text_delta", delta: "now Y" });

    await vi.waitFor(() => expect(rows().some((r) => r.includes("now Y"))).toBe(true));
    const texts = rows();
    expect(texts.filter((r) => r.includes("also Y"))).toHaveLength(1);
    const order = ["do X", "working on X", "X is done", "also Y", "now Y"].map((t) =>
      texts.findIndex((r) => r.includes(t)),
    );
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
  });

  it("disappears when the send fails", async () => {
    sendOk = false;
    await send("lost message");
    await vi.waitFor(() => expect(rows().some((r) => r.includes("lost message"))).toBe(false));
    sendOk = true;
  });
});
