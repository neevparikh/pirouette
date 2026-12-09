/** Tracks the version of the dashboard files on disk, so open dashboards can
 *  learn that an update replaced them without a server restart (`pru
 *  self-update` and `pru sync` skip the restart when only dist/web/ changed).
 *
 *  Polls rather than using fs.watch: `npm install -g` replaces the whole
 *  package directory, which a watch on the old directory never sees. Each
 *  poll stats every file (cheap); the files are hashed only when the stats
 *  change and then hold still for a whole interval, so a half-finished
 *  install never gets announced. */

import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";

export const UI_VERSION_POLL_MS = 10_000;

export class UiVersionWatcher {
  private version: string | null = null;
  /** Stat signature the current `version` was hashed from. */
  private settledSignature: string | null = null;
  /** A new signature seen on the last poll, waiting to hold still. */
  private pendingSignature: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;

  constructor(
    private readonly webDir: string,
    private readonly onChange: (version: string) => void,
    private readonly intervalMs = UI_VERSION_POLL_MS,
  ) {}

  /** Content hash of the dashboard files, or null if they couldn't be read. */
  current(): string | null {
    return this.version;
  }

  /** Take the initial version (not announced), then poll. */
  async start(): Promise<void> {
    const signature = await statSignature(this.webDir);
    if (signature !== null) {
      this.settledSignature = signature;
      this.version = await contentHash(this.webDir);
    }
    this.timer = setInterval(() => void this.poll(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const signature = await statSignature(this.webDir);
      if (signature === null || signature === this.settledSignature) {
        this.pendingSignature = null;
        return;
      }
      if (signature !== this.pendingSignature) {
        this.pendingSignature = signature;
        return;
      }
      const version = await contentHash(this.webDir);
      if (version === null) return;
      this.settledSignature = signature;
      this.pendingSignature = null;
      if (version !== this.version) {
        this.version = version;
        this.onChange(version);
      }
    } finally {
      this.polling = false;
    }
  }
}

async function listFiles(dir: string, rel = ""): Promise<string[]> {
  const entries = await readdir(path.join(dir, rel), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...(await listFiles(dir, relPath)));
    else if (entry.isFile()) files.push(relPath);
  }
  return files.sort();
}

async function statSignature(dir: string): Promise<string | null> {
  try {
    const parts: string[] = [];
    for (const rel of await listFiles(dir)) {
      const st = await stat(path.join(dir, rel));
      parts.push(`${rel} ${st.size} ${st.mtimeMs} ${st.ino}`);
    }
    return parts.join("\n");
  } catch {
    return null;
  }
}

async function contentHash(dir: string): Promise<string | null> {
  try {
    const hash = createHash("sha256");
    for (const rel of await listFiles(dir)) {
      hash.update(`${rel}\0`);
      hash.update(await readFile(path.join(dir, rel)));
      hash.update("\0");
    }
    return hash.digest("hex").slice(0, 16);
  } catch {
    return null;
  }
}
