// @vitest-environment jsdom
// An update that changes only the dashboard leaves the server (and this
// socket) running, so the tab has to be told it is on old code.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const sockets = [];
const latest = () => sockets[sockets.length - 1];
const broadcast = (envelope) => latest().onmessage({ data: JSON.stringify(envelope) });
const banner = () => document.getElementById("ui-update-banner");
const input = () => document.getElementById("message-input");

let visibility = "visible";
let reloads = 0;

function setVisibility(state) {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
}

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
    close() {
      this.readyState = FakeSocket.CLOSED;
      this.onclose?.();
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
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  // jsdom can't navigate; it reports each attempt, reload() included, as a
  // "not implemented" error, which is how these tests count reloads.
  const consoleError = console.error;
  vi.spyOn(console, "error").mockImplementation((...args) => {
    if (String(args[0]?.message ?? args[0]).includes("navigation")) reloads++;
    else consoleError(...args);
  });
  await import("../app.js");
  latest().open();
  broadcast({ kind: "projects_list", projects: [{ name: "scratchpad" }] });
  broadcast({ kind: "agents_list", agents: [] });
  broadcast({ kind: "ui_version", version: "v1" });
});

beforeEach(() => {
  setVisibility("visible");
  broadcast({ kind: "ui_version", version: "v1" });
  input().value = "";
  reloads = 0;
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("dashboard update notice", () => {
  it("takes the first version it hears as the one it loaded", () => {
    expect(banner().classList.contains("hidden")).toBe(true);
  });

  it("offers a reload when the dashboard changes, and withdraws it if it changes back", () => {
    broadcast({ kind: "ui_version", version: "v2" });
    expect(banner().classList.contains("hidden")).toBe(false);
    expect(reloads).toBe(0);
    document.getElementById("ui-update-reload").click();
    expect(reloads).toBe(1);

    broadcast({ kind: "ui_version", version: "v1" });
    expect(banner().classList.contains("hidden")).toBe(true);
  });

  it("reloads a background tab with nothing typed", () => {
    setVisibility("hidden");
    broadcast({ kind: "ui_version", version: "v2" });
    expect(reloads).toBe(1);
  });

  it("reloads once the tab goes to the background", () => {
    broadcast({ kind: "ui_version", version: "v2" });
    expect(reloads).toBe(0);
    setVisibility("hidden");
    expect(reloads).toBe(1);
  });

  it("doesn't reload over a half-written message", () => {
    input().value = "half a thought";
    setVisibility("hidden");
    broadcast({ kind: "ui_version", version: "v2" });
    expect(reloads).toBe(0);
    expect(banner().classList.contains("hidden")).toBe(false);
  });
});
