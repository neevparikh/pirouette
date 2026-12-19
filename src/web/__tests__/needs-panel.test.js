// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { NeedsPanel, formatNeedsTime } from "../needs-panel.js";

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) };
}

function setup({ wide = true } = {}) {
  document.body.innerHTML = `
    <aside id="panel" class="hidden"><span id="updated"></span><button id="close"></button><div id="body"></div></aside>
    <button id="btn" class="hidden"></button>`;
  const changed = [];
  const panel = new NeedsPanel({
    panel: document.getElementById("panel"),
    body: document.getElementById("body"),
    updated: document.getElementById("updated"),
    button: document.getElementById("btn"),
    close: document.getElementById("close"),
    storage: memoryStorage(),
    isWide: () => wide,
    onChange: (id) => changed.push(id),
  });
  const $ = (id) => document.getElementById(id);
  return { panel, changed, $ };
}

const env = (agentId, markdown) => ({ kind: "agent_needs", agentId, markdown, updatedAt: "2025-01-02T03:04:05.000Z" });

describe("NeedsPanel", () => {
  let t;
  beforeEach(() => {
    t = setup();
  });

  it("shows the selected agent's needs and hides when it needs nothing", () => {
    t.panel.setSelectedAgent("a");
    t.panel.handleEnvelope(env("a", "**Pick** a database"));
    expect(t.$("panel").classList.contains("hidden")).toBe(false);
    expect(t.$("btn").classList.contains("hidden")).toBe(false);
    expect(t.$("body").innerHTML).toContain("<strong>Pick</strong>");
    expect(t.$("updated").textContent).toMatch(/^updated /);

    t.panel.handleEnvelope(env("a", ""));
    expect(t.$("panel").classList.contains("hidden")).toBe(true);
    expect(t.$("btn").classList.contains("hidden")).toBe(true);
    expect(t.changed).toEqual(["a", "a"]);
  });

  it("keeps other agents' needs off the panel but remembers them", () => {
    t.panel.setSelectedAgent("a");
    t.panel.handleEnvelope(env("b", "approve deploy"));
    expect(t.$("panel").classList.contains("hidden")).toBe(true);
    expect(t.panel.has("b")).toBe(true);
    t.panel.setSelectedAgent("b");
    expect(t.$("body").textContent).toContain("approve deploy");
  });

  it("can be closed and reopened, and remembers that", () => {
    t.panel.setSelectedAgent("a");
    t.panel.handleEnvelope(env("a", "x"));
    t.$("close").click();
    expect(t.$("panel").classList.contains("hidden")).toBe(true);
    expect(t.$("btn").classList.contains("hidden")).toBe(false);
    t.panel.handleEnvelope(env("a", "y"));
    expect(t.$("panel").classList.contains("hidden")).toBe(true);
    t.$("btn").click();
    expect(t.$("panel").classList.contains("hidden")).toBe(false);
    expect(t.$("btn").getAttribute("aria-pressed")).toBe("true");
  });

  it("starts closed on narrow screens", () => {
    t = setup({ wide: false });
    t.panel.setSelectedAgent("a");
    t.panel.handleEnvelope(env("a", "x"));
    expect(t.$("panel").classList.contains("hidden")).toBe(true);
    expect(t.$("btn").classList.contains("hidden")).toBe(false);
  });
});

describe("formatNeedsTime", () => {
  it("shows just the time today and adds the date otherwise", () => {
    const now = new Date("2025-01-02T12:00:00");
    expect(formatNeedsTime(new Date("2025-01-02T09:30:00").toISOString(), now)).not.toMatch(/Jan/);
    expect(formatNeedsTime(new Date("2024-12-30T09:30:00").toISOString(), now)).toMatch(/Dec/);
    expect(formatNeedsTime(null)).toBe("");
  });
});

describe("replying to the needs panel", () => {
  it("quotes a clicked item's markdown into the reply, with its own button", async () => {
    const { installQuoteReply } = await import("../quote-reply.js");
    const t = setup();
    t.panel.setSelectedAgent("a");
    t.panel.handleEnvelope(env("a", "1. **Which region?** us-east-1 or eu-west-1\n\n2. Can I delete the old bucket?"));
    const body = t.$("body");
    const items = body.querySelectorAll("[data-quote]");
    expect(items.length).toBeGreaterThan(0);
    const onQuote = vi.fn();
    installQuoteReply(body, onQuote, { rowSelector: "#body", id: "needs-quote-btn" });
    const btn = document.getElementById("needs-quote-btn");
    const item = [...items].find((el) => el.getAttribute("data-quote").includes("delete the old bucket"));
    item.getBoundingClientRect = () => ({ top: 100, bottom: 120, left: 20, right: 300, width: 280, height: 20 });
    body.getBoundingClientRect = () => ({ top: 0, bottom: 500, left: 4, right: 400, width: 396, height: 500 });
    document.elementFromPoint = () => item;
    body.dispatchEvent(new MouseEvent("mousemove", { clientX: 50, clientY: 110 }));
    expect(btn.classList.contains("hidden")).toBe(false);
    expect(btn.style.left).toBe("4px");
    btn.click();
    expect(onQuote).toHaveBeenCalledWith(expect.stringContaining("Can I delete the old bucket?"));
  });
});
