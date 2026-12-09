/**
 * UI-only updates: `scripts/pirouette-fingerprint.mjs` and the worker in
 * `scripts/pirouette-self-update.sh` that uses it to skip the restart.
 *
 * The worker tests run the real script end to end with `npm`, `sudo` and
 * `pirouette` stubbed on PATH: the fake `npm install -g <dir>` copies <dir>
 * over the fake global install, and the fake `sudo` records what it was
 * asked to run.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// @ts-expect-error -- plain .mjs script, no type declarations
import { fingerprint } from "../../../../scripts/pirouette-fingerprint.mjs";

const SCRIPTS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "scripts",
);
const WORKER = path.join(SCRIPTS, "pirouette-self-update.sh");

/** A minimal built package: server code, dashboard, one dependency. */
function fakePackage(root: string, over: { version?: string; server?: string; web?: string; dep?: string } = {}): string {
  const files: Record<string, string> = {
    "package.json": JSON.stringify({
      name: "@neevparikh/pirouette",
      version: over.version ?? "1.0.0",
      dependencies: { dep: "^1.0.0" },
    }),
    "dist/cli/index.js": "#!/bin/sh\necho pirouette\n",
    "dist/server/index.js": over.server ?? "// server v1\n",
    "dist/web/app.js": over.web ?? "// dashboard v1\n",
    "CHANGELOG.md": `# ${over.version ?? "1.0.0"}\n`,
    "node_modules/dep/package.json": JSON.stringify({ name: "dep", version: over.dep ?? "1.0.0" }),
  };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), body);
  }
  chmodSync(path.join(root, "dist/cli/index.js"), 0o755);
  return root;
}

const tmp = () => mkdtempSync(path.join(tmpdir(), "pirouette-ui-only-"));

describe("pirouette-fingerprint", () => {
  const fp = (over: Parameters<typeof fakePackage>[1] = {}) => fingerprint(fakePackage(tmp(), over)) as string;

  it("ignores the version, the changelog and the dashboard", () => {
    expect(fp({ version: "1.0.1", web: "// dashboard v2\n" })).toBe(fp());
  });

  it.each([
    ["server code", { server: "// server v2\n" }],
    ["a dependency's version", { dep: "1.0.1" }],
  ])("changes with %s", (_name, over) => {
    expect(fp(over)).not.toBe(fp());
  });

  it("changes with package.json fields other than the version", () => {
    const dir = fakePackage(tmp());
    const before = fingerprint(dir);
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    pkg.dependencies.other = "^2.0.0";
    writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg));
    expect(fingerprint(dir)).not.toBe(before);
  });

  it("refuses linked dependencies, whose contents its version can't vouch for", () => {
    const dir = fakePackage(tmp());
    symlinkSync(tmp(), path.join(dir, "node_modules", "linked"));
    expect(() => fingerprint(dir)).toThrow(/symlink/);
  });
});

/** Run the worker with `newPackage` as the thing `npm install -g` installs.
 *  Returns the commands the fake sudo was asked to run and the log. */
function runWorker(
  newPackage: Parameters<typeof fakePackage>[1],
  env: Record<string, string> = {},
  worker = WORKER,
) {
  const root = tmp();
  const install = fakePackage(path.join(root, "global", "pirouette"));
  const next = fakePackage(path.join(root, "next"), newPackage);
  const bin = path.join(root, "bin");
  const dataDir = path.join(root, "data");
  mkdirSync(bin);
  mkdirSync(dataDir);
  writeFileSync(path.join(dataDir, "self-update-notice.json"), "{}");
  symlinkSync(path.join(install, "dist/cli/index.js"), path.join(bin, "pirouette"));
  const sudoLog = path.join(root, "sudo.log");
  writeFileSync(
    path.join(bin, "npm"),
    `#!/bin/sh\n[ "$1 $2" = "install -g" ] || exit 1\nrm -rf ${install}\ncp -a "$3" ${install}\n`,
  );
  writeFileSync(path.join(bin, "sudo"), `#!/bin/sh\necho "$*" >> ${sudoLog}\n`);
  chmodSync(path.join(bin, "npm"), 0o755);
  chmodSync(path.join(bin, "sudo"), 0o755);

  const output = execFileSync("bash", [worker], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: root,
      PIROUETTE_PACKAGE: next,
      PIROUETTE_DATA_DIR: dataDir,
      PIROUETTE_UPDATE_SETTLE: "0",
      PIROUETTE_UPDATE_HEALTH_TIMEOUT: "0",
      ...env,
    },
  });
  const sudo = existsSync(sudoLog) ? readFileSync(sudoLog, "utf8") : "";
  const noticeLeft = existsSync(path.join(dataDir, "self-update-notice.json"));
  const installed = readFileSync(path.join(install, "dist/web/app.js"), "utf8");
  rmSync(root, { recursive: true, force: true });
  return { output, sudo, noticeLeft, installed };
}

describe("self-update worker", () => {
  it("installs a dashboard-only update without restarting", () => {
    const run = runWorker({ version: "1.0.1", web: "// dashboard v2\n" });
    expect(run.installed).toBe("// dashboard v2\n");
    expect(run.sudo).not.toContain("restart");
    expect(run.output).toContain("UI-only update");
    // Otherwise the next, unrelated restart would act on it.
    expect(run.noticeLeft).toBe(false);
  });

  it("restarts when server code changed", () => {
    const run = runWorker({ version: "1.0.1", server: "// server v2\n", web: "// dashboard v2\n" });
    expect(run.sudo).toContain("systemctl restart pirouette");
    expect(run.noticeLeft).toBe(true);
  });

  it("restarts a dashboard-only update when told to", () => {
    const run = runWorker({ web: "// dashboard v2\n" }, { PIROUETTE_UPDATE_RESTART: "always" });
    expect(run.sudo).toContain("systemctl restart pirouette");
  });

  it("restarts when the installed package has no fingerprint script to compare with", () => {
    // Run a copy of the worker from a directory without the script, as an
    // install that predates it would.
    const dir = tmp();
    const worker = path.join(dir, "pirouette-self-update.sh");
    cpSync(WORKER, worker);
    const run = runWorker({ web: "// dashboard v2\n" }, {}, worker);
    rmSync(dir, { recursive: true, force: true });
    expect(run.sudo).toContain("systemctl restart pirouette");
  });
});
