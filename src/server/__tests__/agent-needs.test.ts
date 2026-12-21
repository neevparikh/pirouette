import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentNeedsStore, NEEDS_MAX_BYTES, needsGuidance, summaryGuidance, type AgentNeeds } from "../agent-needs.js";

describe("AgentNeedsStore", () => {
  let dir: string;
  let changes: AgentNeeds[];
  let store: AgentNeedsStore;

  beforeEach(async () => {
    dir = path.join(await mkdtemp(path.join(tmpdir(), "needs-")), "needs");
    changes = [];
    store = new AgentNeedsStore({ dir, onChange: (n) => changes.push(n), debounceMs: 10 });
  });
  afterEach(async () => {
    store.stop();
    await rm(path.dirname(dir), { recursive: true, force: true });
  });

  it("puts each agent's file in the needs dir and rejects ids that aren't plain tokens", () => {
    expect(store.pathFor("ab12cd34")).toBe(path.join(dir, "ab12cd34.md"));
    expect(() => store.pathFor("../x")).toThrow();
  });

  it("loads files already on disk at start, ignoring empty ones and other files", async () => {
    await store.start();
    await writeFile(path.join(dir, "aaaa.md"), "# need a decision\n");
    await writeFile(path.join(dir, "bbbb.md"), "  \n");
    await writeFile(path.join(dir, "notes.txt"), "x");
    store.stop();
    const fresh = new AgentNeedsStore({ dir, onChange: () => {} });
    await fresh.start();
    fresh.stop();
    expect(fresh.snapshot().map((n) => [n.agentId, n.markdown])).toEqual([["aaaa", "# need a decision\n"]]);
    expect(fresh.get("aaaa").updatedAt).toMatch(/^\d{4}-/);
  });

  it("broadcasts when a file is written, rewritten and emptied, and not when unchanged", async () => {
    await store.start();
    const file = store.pathFor("ab12");
    await writeFile(file, "one");
    await vi.waitFor(() => expect(changes.map((c) => c.markdown)).toEqual(["one"]));
    await writeFile(file, "two");
    await vi.waitFor(() => expect(changes.map((c) => c.markdown)).toEqual(["one", "two"]));
    await store.refresh("ab12");
    expect(changes).toHaveLength(2);
    await writeFile(file, "");
    await vi.waitFor(() => expect(changes.map((c) => c.markdown)).toEqual(["one", "two", ""]));
    expect(store.snapshot()).toEqual([]);
  });

  it("cuts off very large files", async () => {
    await store.start();
    await writeFile(store.pathFor("big"), "x".repeat(NEEDS_MAX_BYTES + 10));
    await store.refresh("big");
    expect(store.get("big").markdown).toContain("cut off");
    expect(store.get("big").markdown.length).toBeLessThan(NEEDS_MAX_BYTES + 100);
  });

  it("deletes the file and clears the panel when the agent is removed", async () => {
    await store.start();
    await writeFile(store.pathFor("gone"), "please approve");
    await store.refresh("gone");
    changes = [];
    store.remove("gone");
    expect(changes).toEqual([{ agentId: "gone", markdown: "", updatedAt: null }]);
    await store.refresh("gone");
    expect(store.get("gone").markdown).toBe("");
  });
});

describe("needsGuidance", () => {
  it("names the file and says to keep only what is open now", () => {
    const text = needsGuidance("/data/needs/ab12.md");
    expect(text).toContain("`/data/needs/ab12.md`");
    expect(text).toMatch(/Never keep a record of earlier decisions/);
    expect(text).toMatch(/empty the file/);
  });
});

describe("summaryGuidance", () => {
  it("names the file and says to keep it current, not a log", () => {
    const text = summaryGuidance("/data/summary/ab12.md");
    expect(text).toContain("`/data/summary/ab12.md`");
    expect(text).toMatch(/hasn't seen yet/);
    expect(text).toMatch(/Never keep a log/);
    expect(text).toMatch(/Empty the file/);
  });
});
