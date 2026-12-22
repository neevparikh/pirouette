#!/usr/bin/env node
// scripts/check-summary-remove.mjs
//
// End-to-end check for removing items from the side panel's summary, run
// against a real browser: hovering an item shows a ✕ in its right gutter,
// the pointer can reach it across the blank right of short text, and
// clicking it posts the item's markdown and redraws the panel without it.
//
// Serves src/web/ over a stub backend (one agent with a summary) and
// drives Chromium:
//
//   node scripts/check-summary-remove.mjs
//
// Env:
//   CHROMIUM_PATH  explicit browser binary (defaults to playwright's own)

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { chromium } from "playwright";

const WEB_ROOT = fileURLToPath(new URL("../src/web/", import.meta.url));
const AGENT_ID = "agent-1";
const MIME = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

const PROJECT = {
  name: "scratchpad",
  repoUrl: null,
  repoPath: "/tmp/pirouette-check",
  worktreesDir: "/tmp/pirouette-check/worktrees",
  defaultBranch: null,
  createdAt: new Date().toISOString(),
};

const AGENT = {
  id: AGENT_ID,
  name: "a-chat-with-a-fairly-long-name",
  projectName: PROJECT.name,
  worktreePath: PROJECT.repoPath,
  branchName: null,
  sessionDir: `${PROJECT.repoPath}/session`,
  state: "waiting_input",
  createdAt: new Date().toISOString(),
  lastActivity: new Date().toISOString(),
  model: "demo-model",
  thinkingLevel: "off",
  usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
};

let summary = "Working on the thing.\n\n- found A\n- found B, which is a longer item\n";
const removals = [];

async function startStubServer() {
  const sockets = new Set();
  const broadcast = () => {
    const env = { kind: "agent_summary", agentId: AGENT_ID, markdown: summary, updatedAt: new Date().toISOString() };
    for (const ws of sockets) ws.send(JSON.stringify(env));
  };
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    if (path === `/api/agents/${AGENT_ID}/summary/remove` && req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const { text } = JSON.parse(raw);
      removals.push(text);
      summary = summary.replace(`${text}\n`, "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ removed: true }));
      broadcast();
      return;
    }
    if (path.startsWith("/api/")) {
      let body = {};
      if (path === "/api/agents") body = [AGENT];
      else if (path === "/api/projects") body = [PROJECT];
      else if (path.endsWith("/messages")) body = { messages: [] };
      else if (path === "/api/skills") body = { skills: [] };
      else if (path === "/api/commands") body = { commands: [] };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
      return;
    }
    const file = path === "/" ? "index.html" : path.replace(/^\//, "");
    try {
      const buf = await readFile(join(WEB_ROOT, file));
      res.writeHead(200, { "content-type": MIME[extname(file)] ?? "text/plain" });
      res.end(buf);
    } catch {
      res.writeHead(404).end("not found");
    }
  });
  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (ws) => {
    sockets.add(ws);
    ws.on("close", () => sockets.delete(ws));
    ws.send(JSON.stringify({ kind: "projects_list", projects: [PROJECT] }));
    ws.send(JSON.stringify({ kind: "agents_list", agents: [AGENT] }));
    broadcast();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    async close() {
      wss.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const failures = [];
function expect(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${ok ? "  ok  " : "  FAIL"} ${label}: ${JSON.stringify(actual)}`);
  if (!ok) failures.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const stub = await startStubServer();
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
});
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on("pageerror", (err) => failures.push(`page error: ${err.message}`));
  await page.goto(`http://127.0.0.1:${stub.port}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-agent-id]");
  await page.click(`[data-agent-id="${AGENT_ID}"]`);
  await page.waitForSelector('#summary-body [data-quote="- found A"]');

  const item = page.locator('#summary-body [data-quote="- found A"]');
  const box = await item.boundingBox();
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + 30, y);
  const remove = page.locator("#summary-quote-btn-remove");
  expect("✕ shows on hover", await remove.isVisible(), true);
  const btnBox = await remove.boundingBox();
  expect("✕ sits right of the item", Math.round(btnBox.x) >= Math.round(box.x + box.width) - 1, true);
  // Walk across the blank right of the short text to the button.
  for (let x = box.x + 80; x < btnBox.x + btnBox.width / 2; x += 40) {
    await page.mouse.move(x, y);
  }
  await page.mouse.move(btnBox.x + btnBox.width / 2, btnBox.y + btnBox.height / 2);
  expect("✕ stays while the pointer reaches it", await remove.isVisible(), true);
  await page.screenshot({ path: "/tmp/pirouette-summary-remove.png" });
  await remove.click();
  await page.waitForSelector('#summary-body [data-quote="- found A"]', { state: "detached" });
  expect("posted the item's markdown", removals, ["- found A"]);
  expect(
    "panel redrawn without it",
    await page.locator("#summary-body [data-quote]").evaluateAll((els) => els.map((e) => e.getAttribute("data-quote"))),
    ["Working on the thing.", "- found B, which is a longer item"],
  );
  expect("message box untouched", await page.inputValue("#message-input").catch(() => ""), "");
} finally {
  await browser.close();
  await stub.close();
}

if (failures.length) {
  console.error(`\n${failures.length} failure(s):\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.log("\nall ok");
