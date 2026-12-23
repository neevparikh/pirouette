// @vitest-environment jsdom
// The chat list nests a chat under the chat that launched it, and keeps
// each tree closed until it is opened.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const sockets = [];

function makeAgent(id, state = "waiting_input", extra = {}) {
  return {
    id, name: id, projectName: "scratchpad", state, model: "demo-model",
    createdAt: new Date().toISOString(), lastActivity: new Date().toISOString(),
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    ...extra,
  };
}

function broadcast(envelope) {
  sockets[sockets.length - 1].onmessage({ data: JSON.stringify(envelope) });
}
const row = (id) => document.querySelector(`[data-agent-row="${id}"]`);
const shown = () => [...document.querySelectorAll("[data-agent-row]")].map((r) => r.dataset.agentRow);
const toggle = (id) => document.querySelector(`[data-agent-toggle="${id}"]`);
const hiddenCount = (id) => document.querySelector(`[data-agent-hidden="${id}"]`);

beforeAll(async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  document.documentElement.innerHTML = readFileSync(resolve(here, "../index.html"), "utf8");
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {} }));
  class FakeSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor() {
      this.readyState = FakeSocket.CONNECTING;
      sockets.push(this);
    }
    open() {
      this.readyState = FakeSocket.OPEN;
      this.onopen?.();
    }
  }
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    let data = {};
    if (url === "/api/skills") data = { skills: [] };
    else if (url === "/api/commands") data = { commands: [] };
    else if (url === "/themes.json") data = [];
    return { ok: true, json: async () => data };
  }));
  await import("../app.js");
  sockets[sockets.length - 1].open();
  broadcast({ kind: "projects_list", projects: [{ name: "scratchpad" }, { name: "repo" }] });
  broadcast({
    kind: "agents_list",
    agents: [
      makeAgent("captain"),
      makeAgent("crew", "running", { launchedBy: "captain", projectName: "repo" }),
      makeAgent("helper", "waiting_input", { launchedBy: "crew", projectName: "repo" }),
      makeAgent("loner"),
    ],
  });
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("agent trees in the chat list", () => {
  it("starts with every tree closed and says what each one hides", () => {
    expect(shown()).toEqual(["captain", "loner"]);
    expect(toggle("captain").getAttribute("aria-expanded")).toBe("false");
    expect(toggle("loner")).toBeNull();
    expect(hiddenCount("captain").textContent).toBe("+2");
    expect(hiddenCount("captain").className).toContain("text-base16-green");
    expect(row("captain").querySelector("[data-agent-id]").title).toContain("2 chats under it, 1 working");
    expect(document.getElementById("agent-list").textContent).toContain(
      "2 chats under their launcher in another project",
    );
  });

  it("opens a level per click, indented, in the launcher's project section", () => {
    toggle("captain").click();
    expect(shown()).toEqual(["captain", "crew", "loner"]);
    expect(row("crew").dataset.agentDepth).toBe("1");
    expect(row("crew").textContent).toContain("repo");
    expect(hiddenCount("captain")).toBeNull();
    expect(hiddenCount("crew").textContent).toBe("+1");
    toggle("crew").click();
    expect(shown()).toEqual(["captain", "crew", "helper", "loner"]);
    expect(row("helper").dataset.agentDepth).toBe("2");
    // Its project is named on `crew`, where the tree leaves scratchpad.
    expect(row("helper").textContent).not.toContain("repo");
    expect(JSON.parse(localStorage.getItem("pirouette-expanded-agents")).sort()).toEqual(["captain", "crew"]);
  });

  it("closes again, and marks a closed tree that holds the open chat", () => {
    row("helper").querySelector("[data-agent-id]").click();
    toggle("captain").click();
    expect(shown()).toEqual(["captain", "loner"]);
    expect(hiddenCount("captain").className).toContain("text-base16-cyan");
    expect(row("captain").querySelector("[data-agent-id]").title).toContain("including the open chat");
  });

  it("opens the trees above a chat when it is opened from elsewhere", () => {
    location.hash = "agent=loner";
    window.dispatchEvent(new Event("hashchange"));
    location.hash = "agent=helper";
    window.dispatchEvent(new Event("hashchange"));
    expect(shown()).toEqual(["captain", "crew", "helper", "loner"]);
  });

  it("moves a chat when its launcher changes, and up a level when its launcher is archived", () => {
    broadcast({ kind: "agent_updated", agentId: "helper", agent: { launchedBy: "captain" } });
    expect(shown()).toEqual(["captain", "crew", "helper", "loner"]);
    expect(row("helper").dataset.agentDepth).toBe("1");
    broadcast({ kind: "agent_updated", agentId: "captain", agent: { archived: true } });
    expect(shown()).toEqual(["crew", "helper", "loner"]);
    expect(row("crew").dataset.agentDepth).toBe("0");
  });

  it("archives the chats nested under an archived one, and puts them back if that fails", async () => {
    broadcast({ kind: "agent_updated", agentId: "captain", agent: { archived: false } });
    broadcast({ kind: "agent_updated", agentId: "helper", agent: { launchedBy: "crew" } });
    expect(shown()).toEqual(["captain", "crew", "helper", "loner"]);
    const button = () => document.querySelector('[data-agent-archive="captain"]');
    expect(button().title).toBe("archive this chat and the 2 chats under it");

    vi.stubGlobal("alert", vi.fn());
    fetch.mockImplementationOnce(async () => ({ ok: false, json: async () => ({ error: "boom" }) }));
    button().click();
    expect(shown()).toEqual(["loner"]);
    await vi.waitFor(() => expect(shown()).toEqual(["captain", "crew", "helper", "loner"]));
    expect(alert).toHaveBeenCalledWith("boom");

    // The shortcut skips the chats that are going away too.
    row("captain").querySelector("[data-agent-id]").click();
    document.getElementById("message-input").dispatchEvent(
      new KeyboardEvent("keydown", { code: "KeyA", altKey: true, shiftKey: true, bubbles: true, cancelable: true }),
    );
    expect(shown()).toEqual(["loner"]);
    expect(location.hash).toContain("loner");
  });
});
