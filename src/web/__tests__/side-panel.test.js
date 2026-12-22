// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { SidePanel, formatNeedsTime, clampPanelWidth, sectionToFit, MIN_PANEL_WIDTH } from "../side-panel.js";

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

function setup({ wide = true, storage = memoryStorage() } = {}) {
  document.body.innerHTML = `
    <div id="wrap"><aside id="panel" class="hidden">
      <div id="resizer"></div>
      <section id="ssec" class="hidden"><span id="supdated"></span><button class="close" id="sclose"></button><div id="sbody"></div></section>
      <section id="nsec" class="hidden"><span id="updated"></span><button class="close" id="close"></button><div id="body"></div></section>
    </aside></div>
    <button id="btn" class="hidden"></button>`;
  const changed = [];
  const $ = (id) => document.getElementById(id);
  const panel = new SidePanel({
    panel: $("panel"),
    button: $("btn"),
    closeButtons: [...document.querySelectorAll(".close")],
    resizer: $("resizer"),
    summary: { section: $("ssec"), body: $("sbody"), updated: $("supdated") },
    needs: { section: $("nsec"), body: $("body"), updated: $("updated") },
    storage,
    isWide: () => wide,
    onChange: (id) => changed.push(id),
  });
  return { panel, changed, $, storage };
}

const env = (agentId, markdown) => ({ kind: "agent_needs", agentId, markdown, updatedAt: "2025-01-02T03:04:05.000Z" });
const summary = (agentId, markdown, updatedAt = "2025-01-02T03:04:05.000Z") => ({ kind: "agent_summary", agentId, markdown, updatedAt });

describe("SidePanel", () => {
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

describe("SidePanel summary", () => {
  let t;
  beforeEach(() => {
    t = setup();
  });

  it("shows the summary above the needs, each only while it has content", () => {
    t.panel.setSelectedAgent("a");
    t.panel.handleEnvelope(summary("a", "Working on **the parser**"));
    expect(t.$("panel").classList.contains("hidden")).toBe(false);
    expect(t.$("ssec").classList.contains("hidden")).toBe(false);
    expect(t.$("nsec").classList.contains("hidden")).toBe(true);
    expect(t.$("btn").textContent).toBe("summary");
    expect(t.$("sbody").innerHTML).toContain("<strong>the parser</strong>");
    expect(t.panel.has("a")).toBe(false);
    expect(t.panel.hasSummary("a")).toBe(true);

    t.panel.handleEnvelope(env("a", "approve?"));
    expect(t.$("nsec").classList.contains("hidden")).toBe(false);
    expect(t.$("btn").textContent).toBe("needs");
    expect(t.$("panel").classList.contains("side-panel-both")).toBe(true);

    t.panel.handleEnvelope(summary("a", ""));
    expect(t.$("ssec").classList.contains("hidden")).toBe(true);
    expect(t.$("panel").classList.contains("hidden")).toBe(false);
    t.panel.handleEnvelope(env("a", ""));
    expect(t.$("panel").classList.contains("hidden")).toBe(true);
    expect(t.$("btn").classList.contains("hidden")).toBe(true);
  });

  it("highlights paragraphs added since the user last looked, not on the first look", () => {
    t.panel.setSelectedAgent("a");
    t.panel.handleEnvelope(summary("a", "- step one done\n- tests pass", "2025-01-02T03:04:05.000Z"));
    expect(t.$("sbody").querySelectorAll(".doc-new")).toHaveLength(0);

    t.panel.handleEnvelope(summary("a", "- step one done\n- tests pass\n- found a bug in X", "2025-01-02T03:05:00.000Z"));
    const fresh = [...t.$("sbody").querySelectorAll(".doc-new")].map((el) => el.textContent.trim());
    expect(fresh).toEqual(["found a bug in X"]);

    // Already seen: coming back to the agent shows nothing new.
    t.panel.setSelectedAgent("b");
    t.panel.setSelectedAgent("a");
    expect(t.$("sbody").querySelectorAll(".doc-new")).toHaveLength(0);
  });

  it("doesn't count a summary as seen while the panel is closed", () => {
    t.panel.setSelectedAgent("a");
    t.panel.handleEnvelope(summary("a", "first", "2025-01-02T03:04:05.000Z"));
    t.panel.setOpen(false);
    t.panel.handleEnvelope(summary("a", "first\n\nsecond", "2025-01-02T03:05:00.000Z"));
    t.panel.setSelectedAgent("b");
    t.panel.setSelectedAgent("a");
    t.panel.setOpen(true);
    expect([...t.$("sbody").querySelectorAll(".doc-new")].map((el) => el.textContent.trim())).toEqual(["second"]);
    // Now it has been on screen, so it is seen.
    t.panel.setSelectedAgent("b");
    t.panel.setSelectedAgent("a");
    expect(t.$("sbody").querySelectorAll(".doc-new")).toHaveLength(0);
  });

  it("highlights across reloads using the stored seen-set", () => {
    t.panel.setSelectedAgent("a");
    t.panel.handleEnvelope(summary("a", "old news"));
    const again = setup({ storage: t.storage });
    again.panel.setSelectedAgent("a");
    again.panel.handleEnvelope(summary("a", "old news\n\nnew result", "2025-01-02T04:00:00.000Z"));
    expect([...again.$("sbody").querySelectorAll(".doc-new")].map((el) => el.textContent.trim())).toEqual(["new result"]);
  });
});

describe("resizing the side panel", () => {
  it("clamps widths to what fits beside the transcript", () => {
    expect(clampPanelWidth(10, 2000)).toBe(MIN_PANEL_WIDTH);
    expect(clampPanelWidth(500, 2000)).toBe(500);
    expect(clampPanelWidth(1900, 2000)).toBe(2000 - 320);
    expect(clampPanelWidth(500, 300)).toBe(MIN_PANEL_WIDTH);
  });

  it("drags the left edge to resize, remembers the width, and resets on double-click", () => {
    const t = setup();
    t.$("panel").getBoundingClientRect = () => ({ width: 400 });
    t.$("wrap").getBoundingClientRect = () => ({ width: 1600 });
    const r = t.$("resizer");
    const pe = (type, clientX) => {
      const e = new MouseEvent(type, { clientX, button: 0, bubbles: true });
      Object.defineProperty(e, "pointerId", { value: 1 });
      return e;
    };
    r.dispatchEvent(pe("pointerdown", 1000));
    r.dispatchEvent(pe("pointermove", 900));
    expect(t.$("panel").style.width).toBe("500px");
    r.dispatchEvent(pe("pointerup", 900));
    expect(t.storage.getItem("pirouette.sidePanelWidth")).toBe("500");

    const again = setup({ storage: t.storage });
    expect(again.$("panel").style.width).toBe("500px");
    again.$("resizer").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(again.$("panel").style.width).toBe("");
    expect(t.storage.getItem("pirouette.sidePanelWidth")).toBe(null);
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

describe("removing from the summary", () => {
  it("puts a remove button in the hovered item's right gutter that passes it the item", async () => {
    const { installQuoteReply } = await import("../quote-reply.js");
    const t = setup();
    t.panel.setSelectedAgent("a");
    t.panel.handleEnvelope(env("a", "- found A\n- found B"));
    const body = t.$("body");
    const onQuote = vi.fn();
    const onRemove = vi.fn();
    installQuoteReply(body, onQuote, { rowSelector: "#body", id: "summary-quote-btn", onRemove });
    const remove = document.getElementById("summary-quote-btn-remove");
    const item = [...body.querySelectorAll("[data-quote]")].find((el) => el.getAttribute("data-quote") === "- found B");
    item.getBoundingClientRect = () => ({ top: 100, bottom: 120, left: 20, right: 380, width: 360, height: 20 });
    body.getBoundingClientRect = () => ({ top: 0, bottom: 500, left: 4, right: 400, width: 396, height: 500 });
    document.elementFromPoint = () => item;
    body.dispatchEvent(new MouseEvent("mousemove", { clientX: 50, clientY: 110 }));
    expect(remove.classList.contains("hidden")).toBe(false);
    expect(remove.style.left).toBe("380px");
    // Crossing the blank right of the text keeps it on this item.
    document.elementFromPoint = () => body;
    body.dispatchEvent(new MouseEvent("mousemove", { clientX: 390, clientY: 110 }));
    expect(remove.classList.contains("hidden")).toBe(false);
    remove.click();
    expect(onRemove).toHaveBeenCalledWith("- found B", item);
    expect(onQuote).not.toHaveBeenCalled();
    expect(remove.classList.contains("hidden")).toBe(true);
  });

  it("has no remove button where removing isn't offered", async () => {
    const { installQuoteReply } = await import("../quote-reply.js");
    const t = setup();
    installQuoteReply(t.$("body"), vi.fn(), { rowSelector: "#body", id: "plain-quote-btn" });
    expect(document.getElementById("plain-quote-btn-remove")).toBeNull();
  });
});

describe("sectionToFit", () => {
  it.each([
    [100, 600, "summary"],
    [600, 100, "needs"],
    [100, 200, null],
    [500, 900, null],
    [400, 401, "summary"],
  ])("summary %i, needs %i in an 800px panel -> %s", (summaryHeight, needsHeight, expected) => {
    expect(sectionToFit(800, summaryHeight, needsHeight)).toBe(expected);
  });
});
