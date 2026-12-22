// The side panel beside the transcript: live views of two documents the
// selected agent keeps for the user (see src/server/agent-needs.ts):
//
//   - summary: what it is doing and what it has found that you haven't
//     seen. Paragraphs that are new since you last looked are highlighted.
//   - needs: what it needs from you right now.
//
// The server sends `agent_summary` / `agent_needs` whenever an agent's file
// changes; empty markdown means there is nothing to show, and that section
// hides. The panel hides when both are empty. Blocks are quotable like the
// agent's messages: app.js installs quote-reply on both bodies, so clicking
// an item starts a reply to it. A summary item's ✕ deletes it from the
// agent's file (AgentNeedsStore.removeBlock). Its left edge can be dragged
// to resize it.

import { renderMessageMarkdown } from "./message-markdown.js";
import { escHtml } from "./render.js";

const OPEN_KEY = "pirouette.needsPanel";
const WIDTH_KEY = "pirouette.sidePanelWidth";
const SEEN_KEY_PREFIX = "pirouette.summarySeen.";

/** Narrowest the panel can be dragged to, and the least the transcript
 *  keeps beside it, in px. */
export const MIN_PANEL_WIDTH = 240;
export const MIN_TRANSCRIPT_WIDTH = 320;

/** Whether the panel should be open when the user hasn't said: yes where
 *  there is room beside the transcript, no on narrow screens where it
 *  would cover it. */
/** With both sections showing, which one (if either) should shrink to its
 *  content: the one whose content fits in half the panel while the other's
 *  doesn't. Otherwise (both fit, or neither does) they split it evenly.
 *  Heights are the sections' natural heights, in px. */
export function sectionToFit(panelHeight, summaryHeight, needsHeight) {
  const half = panelHeight / 2;
  if (summaryHeight <= half && needsHeight > half) return "summary";
  if (needsHeight <= half && summaryHeight > half) return "needs";
  return null;
}

export function defaultNeedsOpen(wide) {
  return wide;
}

/** "14:05", or "Mar 3, 14:05" when not today. */
export function formatNeedsTime(iso, now = new Date()) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return time;
  return `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

/** A width the user dragged to, kept within what fits beside the
 *  transcript in a container `containerWidth` wide. */
export function clampPanelWidth(width, containerWidth) {
  const max = Math.max(MIN_PANEL_WIDTH, containerWidth - MIN_TRANSCRIPT_WIDTH);
  return Math.round(Math.min(max, Math.max(MIN_PANEL_WIDTH, width)));
}

/** Short stable fingerprint of a block's text, for the seen-set. */
function fingerprint(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return `${(h >>> 0).toString(36)}${text.length.toString(36)}`;
}

/** The innermost quotable blocks of a rendered document (paragraphs, list
 *  items without nested items, …) with their fingerprints. */
export function blockFingerprints(root) {
  return [...root.querySelectorAll("[data-quote]")]
    .filter((el) => !el.querySelector("[data-quote]"))
    .map((el) => ({ el, fp: fingerprint(el.textContent.replace(/\s+/g, " ").trim()) }))
    .filter(({ el }) => el.textContent.trim() !== "");
}

/** One document's section of the panel. */
class DocSection {
  constructor({ section, body, updated, storage, trackSeen = false }) {
    this.section = section;
    this.body = body;
    this.updated = updated;
    this.storage = storage;
    this.trackSeen = trackSeen;
    /** @type {Record<string, {markdown: string, updatedAt: string | null}>} */
    this.byAgent = {};
    this.renderedKey = null;
    this.seenKey = null;
    this.fingerprints = [];
  }

  has(agentId) {
    return !!this.byAgent[agentId]?.markdown;
  }

  set(env) {
    if (env.markdown) this.byAgent[env.agentId] = { markdown: env.markdown, updatedAt: env.updatedAt };
    else delete this.byAgent[env.agentId];
  }

  readSeen(agentId) {
    try {
      const raw = this.storage?.getItem(SEEN_KEY_PREFIX + agentId);
      if (raw == null) return null;
      const list = JSON.parse(raw);
      return Array.isArray(list) ? new Set(list) : null;
    } catch {
      return null;
    }
  }

  writeSeen(agentId, fps) {
    try {
      this.storage?.setItem(SEEN_KEY_PREFIX + agentId, JSON.stringify(fps.slice(0, 500)));
    } catch {
      /* full or private mode: highlights just won't persist */
    }
  }

  render(agentId, { open, flash }) {
    const doc = agentId ? this.byAgent[agentId] : null;
    this.section.classList.toggle("hidden", !doc);
    if (!doc) {
      this.renderedKey = null;
      this.seenKey = null;
      this.body.innerHTML = "";
      this.updated.textContent = "";
      return;
    }
    const key = `${agentId}\n${doc.updatedAt}\n${doc.markdown}`;
    if (key !== this.renderedKey) {
      // Keep the reader's place when the agent rewrites the page under them.
      const scroll = this.renderedKey?.startsWith(`${agentId}\n`) ? this.body.scrollTop : 0;
      this.body.innerHTML = renderMessageMarkdown(doc.markdown, { flow: true, agentId, quotable: true });
      this.body.scrollTop = scroll;
      this.renderedKey = key;
      if (this.trackSeen) {
        this.fingerprints = blockFingerprints(this.body);
        // With nothing recorded yet (first look at this agent), mark
        // nothing new rather than everything.
        const seen = this.readSeen(agentId);
        if (seen) for (const { el, fp } of this.fingerprints) if (!seen.has(fp)) el.classList.add("doc-new");
      }
    }
    // What is on screen while the panel is open counts as seen.
    if (this.trackSeen && open && this.seenKey !== key) {
      this.writeSeen(agentId, this.fingerprints.map((b) => b.fp));
      this.seenKey = key;
    }
    const when = formatNeedsTime(doc.updatedAt);
    this.updated.innerHTML = when ? `updated ${escHtml(when)}` : "";
    this.updated.title = doc.updatedAt ?? "";
    if (flash && open) {
      this.section.classList.remove("doc-flash");
      void this.section.offsetWidth;
      this.section.classList.add("doc-flash");
    }
  }
}

export class SidePanel {
  /** @param {{ panel: HTMLElement, button: HTMLElement, closeButtons: HTMLElement[],
   *    resizer?: HTMLElement,
   *    summary: { section: HTMLElement, body: HTMLElement, updated: HTMLElement },
   *    needs: { section: HTMLElement, body: HTMLElement, updated: HTMLElement },
   *    storage?: Storage, isWide?: () => boolean, onChange?: (agentId: string) => void }} els */
  constructor({ panel, button, closeButtons = [], resizer, summary, needs, storage = globalThis.localStorage, isWide = () => true, onChange = () => {} }) {
    this.panel = panel;
    this.button = button;
    this.storage = storage;
    this.isWide = isWide;
    this.onChange = onChange;
    this.summary = new DocSection({ ...summary, storage, trackSeen: true });
    this.needs = new DocSection({ ...needs, storage });
    this.selectedId = null;
    button.addEventListener("click", () => this.setOpen(!this.isOpen()));
    for (const b of closeButtons) b.addEventListener("click", () => this.setOpen(false));
    if (resizer) this.installResizer(resizer);
    // Re-split the height when the panel or either document's rendered
    // size changes (window resize, panel drag, images loading).
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => this.layout());
      for (const el of [panel, summary.body, needs.body]) ro.observe(el);
      this.resizeObserver = ro;
    }
  }

  /** Split the panel's height between the two sections (see sectionToFit). */
  layout() {
    const both = this.panel.classList.contains("side-panel-both") && !this.panel.classList.contains("hidden");
    let fit = null;
    if (both) {
      const natural = (s) => (s.section.firstElementChild?.offsetHeight ?? 0) + s.body.scrollHeight + 1;
      fit = sectionToFit(this.panel.clientHeight, natural(this.summary), natural(this.needs));
    }
    this.panel.classList.toggle("side-panel-fit-summary", fit === "summary");
    this.panel.classList.toggle("side-panel-fit-needs", fit === "needs");
  }

  /** Whether this agent currently needs anything from the user. */
  has(agentId) {
    return this.needs.has(agentId);
  }

  hasSummary(agentId) {
    return this.summary.has(agentId);
  }

  handleEnvelope(env) {
    const section = env.kind === "agent_summary" ? this.summary : this.needs;
    section.set(env);
    if (env.agentId === this.selectedId) this.render({ flash: env.kind === "agent_summary" ? "summary" : "needs", flashOn: !!env.markdown });
    this.onChange(env.agentId);
  }

  setSelectedAgent(id) {
    this.selectedId = id;
    this.render();
  }

  isOpen() {
    const stored = this.storage?.getItem(OPEN_KEY);
    if (stored === "open") return true;
    if (stored === "closed") return false;
    return defaultNeedsOpen(this.isWide());
  }

  setOpen(open) {
    try {
      this.storage?.setItem(OPEN_KEY, open ? "open" : "closed");
    } catch {
      /* private mode: the toggle just doesn't persist */
    }
    this.render();
  }

  render({ flash = null, flashOn = false } = {}) {
    const id = this.selectedId;
    const hasNeeds = !!id && this.needs.has(id);
    const hasSummary = !!id && this.summary.has(id);
    const any = hasNeeds || hasSummary;
    this.button.classList.toggle("hidden", !any);
    this.button.textContent = hasNeeds ? "needs" : "summary";
    this.button.dataset.kind = hasNeeds ? "needs" : "summary";
    const open = any && this.isOpen();
    this.button.setAttribute("aria-pressed", open ? "true" : "false");
    this.button.title = open ? "Hide this agent's summary and what it needs from you" : "Show this agent's summary and what it needs from you";
    this.panel.classList.toggle("hidden", !open);
    this.panel.classList.toggle("side-panel-both", hasNeeds && hasSummary);
    this.summary.render(id, { open, flash: flashOn && flash === "summary" });
    this.needs.render(id, { open, flash: flashOn && flash === "needs" });
    this.layout();
  }

  /** Drag the panel's left edge to resize it; the width is remembered.
   *  Double-click the edge to go back to the default width. Arrow keys
   *  work on it too. */
  installResizer(handle) {
    const panel = this.panel;
    const containerWidth = () => panel.parentElement?.getBoundingClientRect().width || window.innerWidth;
    const apply = (w) => {
      panel.style.width = `${w}px`;
    };
    const save = (w) => {
      try {
        if (w == null) this.storage?.removeItem?.(WIDTH_KEY);
        else this.storage?.setItem(WIDTH_KEY, String(w));
      } catch {
        /* private mode */
      }
    };
    const stored = Number(this.storage?.getItem(WIDTH_KEY));
    if (Number.isFinite(stored) && stored > 0) apply(Math.max(MIN_PANEL_WIDTH, stored));

    let drag = null;
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      drag = { startX: e.clientX, startWidth: panel.getBoundingClientRect().width, width: null };
      handle.setPointerCapture?.(e.pointerId);
      document.body.classList.add("side-panel-resizing");
    });
    handle.addEventListener("pointermove", (e) => {
      if (!drag) return;
      drag.width = clampPanelWidth(drag.startWidth + (drag.startX - e.clientX), containerWidth());
      apply(drag.width);
    });
    const end = (e) => {
      if (!drag) return;
      if (drag.width != null) save(drag.width);
      drag = null;
      handle.releasePointerCapture?.(e.pointerId);
      document.body.classList.remove("side-panel-resizing");
    };
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
    handle.addEventListener("dblclick", () => {
      panel.style.width = "";
      save(null);
    });
    handle.addEventListener("keydown", (e) => {
      const step = e.shiftKey ? 64 : 16;
      const delta = e.key === "ArrowLeft" ? step : e.key === "ArrowRight" ? -step : 0;
      if (!delta) return;
      e.preventDefault();
      const w = clampPanelWidth(panel.getBoundingClientRect().width + delta, containerWidth());
      apply(w);
      save(w);
    });
  }
}
