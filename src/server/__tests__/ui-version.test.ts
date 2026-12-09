import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { UiVersionWatcher } from "../ui-version.js";

let webDir: string;
let announced: string[];
let watcher: UiVersionWatcher;

beforeEach(async () => {
  webDir = mkdtempSync(path.join(tmpdir(), "pirouette-ui-version-"));
  mkdirSync(path.join(webDir, "vendor"));
  writeFileSync(path.join(webDir, "app.js"), "// v1\n");
  writeFileSync(path.join(webDir, "vendor", "lib.js"), "// lib\n");
  announced = [];
  watcher = new UiVersionWatcher(webDir, (v) => announced.push(v), 60_000);
  await watcher.start();
});

afterEach(() => {
  watcher.stop();
  rmSync(webDir, { recursive: true, force: true });
});

describe("UiVersionWatcher", () => {
  it("knows the version it started with without announcing it", () => {
    expect(watcher.current()).toMatch(/^[0-9a-f]{16}$/);
    expect(announced).toEqual([]);
  });

  it("announces a change once the files have held still for a poll", async () => {
    const before = watcher.current();
    writeFileSync(path.join(webDir, "vendor", "lib.js"), "// lib v2, longer\n");
    await watcher.poll();
    expect(announced).toEqual([]);
    await watcher.poll();
    expect(announced).toEqual([watcher.current()]);
    expect(watcher.current()).not.toBe(before);
    await watcher.poll();
    expect(announced).toHaveLength(1);
  });

  it("waits while the files are still changing", async () => {
    writeFileSync(path.join(webDir, "app.js"), "// v2\n");
    await watcher.poll();
    writeFileSync(path.join(webDir, "new.js"), "// new\n");
    await watcher.poll();
    expect(announced).toEqual([]);
    await watcher.poll();
    expect(announced).toHaveLength(1);
  });

  it("says nothing when a reinstall leaves the contents the same", async () => {
    const before = watcher.current();
    rmSync(path.join(webDir, "app.js"));
    writeFileSync(path.join(webDir, "app.js"), "// v1\n");
    await watcher.poll();
    await watcher.poll();
    expect(announced).toEqual([]);
    expect(watcher.current()).toBe(before);
  });

  it("rides out the directory disappearing mid-install", async () => {
    const before = watcher.current();
    rmSync(webDir, { recursive: true });
    await watcher.poll();
    await watcher.poll();
    expect(announced).toEqual([]);
    expect(watcher.current()).toBe(before);
  });
});
