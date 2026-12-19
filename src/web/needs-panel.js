// The "needs" panel: a live view, beside the transcript, of the document the
// selected agent keeps of what it needs from the user right now (see
// src/server/agent-needs.ts). The server sends `agent_needs` whenever an
// agent's file changes; empty markdown means it needs nothing. Its blocks
// are quotable like the agent's messages: app.js installs quote-reply on
// the body, so clicking an item starts a reply to it.

import { renderMessageMarkdown } from "./message-markdown.js";
import { escHtml } from "./render.js";

const OPEN_KEY = "pirouette.needsPanel";

/** Whether the panel should be open when the user hasn't said: yes where
 *  there is room beside the transcript, no on narrow screens where it
 *  would cover it. */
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

export class NeedsPanel {
  /** @param {{ panel: HTMLElement, body: HTMLElement, updated: HTMLElement,
   *    button: HTMLElement, close: HTMLElement, storage?: Storage,
   *    isWide?: () => boolean, onChange?: (agentId: string) => void }} els */
  constructor({ panel, body, updated, button, close, storage = globalThis.localStorage, isWide = () => true, onChange = () => {} }) {
    this.panel = panel;
    this.body = body;
    this.updated = updated;
    this.button = button;
    this.storage = storage;
    this.isWide = isWide;
    this.onChange = onChange;
    /** @type {Record<string, {markdown: string, updatedAt: string | null}>} */
    this.byAgent = {};
    this.selectedId = null;
    this.renderedKey = null;
    button.addEventListener("click", () => this.setOpen(!this.isOpen()));
    close.addEventListener("click", () => this.setOpen(false));
  }

  /** Whether this agent currently needs anything from the user. */
  has(agentId) {
    return !!this.byAgent[agentId]?.markdown;
  }

  handleEnvelope(env) {
    if (env.markdown) this.byAgent[env.agentId] = { markdown: env.markdown, updatedAt: env.updatedAt };
    else delete this.byAgent[env.agentId];
    if (env.agentId === this.selectedId) this.render({ flash: !!env.markdown });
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

  render({ flash = false } = {}) {
    const needs = this.selectedId ? this.byAgent[this.selectedId] : null;
    this.button.classList.toggle("hidden", !needs);
    const open = !!needs && this.isOpen();
    this.button.setAttribute("aria-pressed", open ? "true" : "false");
    this.button.title = open ? "Hide what this agent needs from you" : "Show what this agent needs from you";
    this.panel.classList.toggle("hidden", !open);
    if (!needs) {
      this.renderedKey = null;
      this.body.innerHTML = "";
      return;
    }
    const key = `${this.selectedId}\n${needs.updatedAt}\n${needs.markdown}`;
    if (key !== this.renderedKey) {
      // Keep the reader's place when the agent rewrites the page under them.
      const scroll = this.renderedKey?.startsWith(`${this.selectedId}\n`) ? this.body.scrollTop : 0;
      this.body.innerHTML = renderMessageMarkdown(needs.markdown, { flow: true, agentId: this.selectedId, quotable: true });
      this.body.scrollTop = scroll;
      this.renderedKey = key;
    }
    const when = formatNeedsTime(needs.updatedAt);
    this.updated.innerHTML = when ? `updated ${escHtml(when)}` : "";
    this.updated.title = needs.updatedAt ?? "";
    if (flash && open) {
      this.panel.classList.remove("needs-flash");
      void this.panel.offsetWidth;
      this.panel.classList.add("needs-flash");
    }
  }
}
