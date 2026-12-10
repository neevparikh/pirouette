// @vitest-environment jsdom
// An `@name` / `@ ` send shows its new chat straight away and creates it on
// the server in the background.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const original = makeAgent("original");
let socket;
let sentMessages;
/** Resolves the pending POST /api/agents with `{ ok, agent | error }`. */
let finishCreate;

function makeAgent(id) {
  return {
    id, name: id, projectName: "scratchpad", state: "waiting_input", model: "demo-model",
    createdAt: new Date().toISOString(), lastActivity: new Date().toISOString(),
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
  };
}

const broadcast = (envelope) => socket.onmessage({ data: JSON.stringify(envelope) });
const input = () => document.getElementById("message-input");
const title = () => document.getElementById("agent-title").textContent;
const sidebarNames = () =>
  [...document.querySelectorAll("[data-agent-id]")].map((el) => el.textContent.replace(/\s+/g, " ").trim());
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
  vi.stubGlobal("alert", vi.fn());
  vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
    let data = {};
    if (opts.method === "POST" && url === "/api/agents") {
      const result = await new Promise((r) => { finishCreate = r; });
      return result.ok
        ? { ok: true, json: async () => result.agent }
        : { ok: false, status: 400, json: async () => ({ error: result.error }) };
    }
    if (opts.method === "POST" && url.endsWith("/message")) {
      sentMessages.push({ url, body: JSON.parse(opts.body) });
    } else if (url.endsWith("/messages")) data = { messages: [] };
    else if (url.endsWith("/stats")) data = { stats: null };
    else if (url === "/api/skills") data = { skills: [] };
    else if (url === "/api/commands") data = { commands: [] };
    else if (url === "/themes.json") data = [];
    return { ok: true, json: async () => data };
  }));
  await import("../app.js");
});

beforeEach(() => {
  sentMessages = [];
  finishCreate = null;
  broadcast({ kind: "projects_list", projects: [{ name: "scratchpad" }] });
  broadcast({ kind: "agents_list", agents: [original] });
  document.querySelector(`[data-agent-id="${original.id}"]`).click();
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("creating a chat", () => {
  it("opens the new chat with the message before the server has created it", async () => {
    await send("@quick do the thing");
    await vi.waitFor(() => expect(finishCreate).not.toBeNull());

    // Still waiting on the server, but the chat is already there and open.
    expect(title()).toBe("quick");
    expect(sidebarNames()).toContain("quick");
    expect(rows().some((r) => r.includes("do the thing"))).toBe(true);
    expect(sentMessages).toEqual([]);
    expect(input().readOnly).toBe(false);

    // A follow-up typed meanwhile waits for the chat too.
    await send("and another");
    // An agents_list (e.g. after a reconnect) doesn't drop the placeholder.
    broadcast({ kind: "agents_list", agents: [original] });
    expect(sidebarNames()).toContain("quick");

    const real = makeAgent("real-quick");
    real.name = "quick";
    finishCreate({ ok: true, agent: real });

    await vi.waitFor(() => expect(sentMessages).toHaveLength(2));
    expect(sentMessages.map((m) => [m.url, m.body.message])).toEqual([
      [`/api/agents/${real.id}/message`, "do the thing"],
      [`/api/agents/${real.id}/message`, "and another"],
    ]);
    expect(title()).toBe("quick");
    expect(sidebarNames().filter((n) => n === "quick")).toHaveLength(1);
    expect(location.hash).toContain(real.id);
    expect(rows().filter((r) => r.includes("do the thing"))).toHaveLength(1);
  });

  it("takes the placeholder away and gives the draft back when creation fails", async () => {
    await send("@ name this for me");
    await vi.waitFor(() => expect(finishCreate).not.toBeNull());
    expect(title()).toBe("new chat");

    finishCreate({ ok: false, error: "no such project" });

    await vi.waitFor(() => expect(input().value).toBe("@ name this for me"));
    expect(alert).toHaveBeenCalledWith(expect.stringContaining("no such project"));
    expect(sidebarNames()).not.toContain("new chat");
    expect(title()).toBe("");
    expect(sentMessages).toEqual([]);
  });
});
