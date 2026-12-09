#!/usr/bin/env node
// Fingerprint of everything in an installed pirouette package that the
// running server depends on: every file except the dashboard (dist/web/)
// and the docs, package.json minus its version, and the name@version of
// every installed dependency.
//
// Updaters (`pru self-update`, `pru sync`) take one before installing and
// one after. If the two match, the update changed only the dashboard, which
// the server reads from disk on every request, so they skip the service
// restart and leave agents running. Anything they can't fingerprint counts
// as a change.
//
// Usage: node pirouette-fingerprint.mjs <package-dir>
// Prints a hex digest; exits non-zero if <package-dir> isn't a package.
//
// Self-contained (Node built-ins only) so the updaters can copy it out of
// the package before the install replaces it.

import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Top-level paths whose changes don't need a restart. */
const HOT_PATHS = new Set(["dist/web", "README.md", "CHANGELOG.md", "LICENSE"]);

/** package.json fields that change on every release without changing what
 *  the server runs. */
const VOLATILE_PACKAGE_FIELDS = new Set(["version", "gitHead"]);

export function fingerprint(packageDir) {
  const root = realpathSync(packageDir);
  const entries = [];

  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  for (const key of Object.keys(pkg)) {
    if (VOLATILE_PACKAGE_FIELDS.has(key) || key.startsWith("_")) delete pkg[key];
  }
  entries.push(`package.json ${JSON.stringify(pkg)}`);

  walkFiles(root, "", entries);
  walkDependencies(path.join(root, "node_modules"), "node_modules", entries);

  const hash = createHash("sha256");
  for (const entry of entries.sort()) hash.update(entry + "\n");
  return hash.digest("hex");
}

function walkFiles(root, rel, entries) {
  for (const name of readdirSync(path.join(root, rel)).sort()) {
    const relPath = rel ? `${rel}/${name}` : name;
    if (relPath === "node_modules" || relPath === "package.json" || HOT_PATHS.has(relPath)) {
      continue;
    }
    const abs = path.join(root, relPath);
    const st = lstatSync(abs);
    if (st.isDirectory()) {
      walkFiles(root, relPath, entries);
    } else if (st.isSymbolicLink()) {
      entries.push(`link ${relPath} ${readlinkSync(abs)}`);
    } else if (st.isFile()) {
      const digest = createHash("sha256").update(readFileSync(abs)).digest("hex");
      entries.push(`file ${relPath} ${digest}`);
    }
  }
}

/** Record name@version for each package under a node_modules dir, nested
 *  ones included. Hashing the trees themselves would read ~170MB; a
 *  published version's contents don't change. */
function walkDependencies(dir, rel, entries) {
  let names;
  try {
    names = readdirSync(dir).sort();
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith(".")) continue;
    if (name.startsWith("@")) {
      walkDependencies(path.join(dir, name), `${rel}/${name}`, entries);
      continue;
    }
    const abs = path.join(dir, name);
    const relPath = `${rel}/${name}`;
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) {
      // Linked dependency (e.g. a workspace): its contents can change
      // without its version doing so, so its version proves nothing.
      throw new Error(`${relPath} is a symlink; can't fingerprint it`);
    }
    if (!st.isDirectory()) continue;
    let version = "?";
    try {
      version = JSON.parse(readFileSync(path.join(abs, "package.json"), "utf8")).version ?? "?";
    } catch {
      // Not a package (or unreadable); the name alone still records it.
    }
    entries.push(`dep ${relPath} ${version}`);
    walkDependencies(path.join(abs, "node_modules"), `${relPath}/node_modules`, entries);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: pirouette-fingerprint.mjs <package-dir>");
    process.exit(2);
  }
  try {
    console.log(fingerprint(dir));
  } catch (err) {
    console.error(`pirouette-fingerprint: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
