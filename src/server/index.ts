/** Pirouette server — HTTP API + WebSocket event streaming.
 *
 *  Two entry points:
 *    - `runServer()` — called by the CLI (`pirouette server`) in-process.
 *    - Executing this file directly still works (`npm run dev` → tsx).
 *
 *  The server reads configuration from env vars so it behaves identically
 *  whether it's started by `npm run dev` locally or by the host bootstrap
 *  (scripts/pirouette-bootstrap.sh) which sets the env before launch.
 */

import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { WebSocket, WebSocketServer } from "ws";

import { getConfig } from "../config.js";
import { AgentManager, QueuedMessageGoneError } from "./agent-manager.js";
import { parseNotifyRequest } from "./agent-notify.js";
import { HostCommandRunner, resolveHostCommands } from "./host-commands.js";
import { ProjectManager } from "./project-manager.js";
import {
  parseWatchRequest,
  spawnPrListener,
  userScopeLauncher,
  WatchManager,
  type WatchMessage,
} from "./watches.js";
import { StateManager } from "./state.js";
import { dashboardCsp, IMAGE_DOCUMENT_CSP } from "./content-security.js";
import { saveUpload, UploadError } from "./uploads.js";
import { sendCompressible, StaticFileCache } from "./http-body.js";
import { UiVersionWatcher } from "./ui-version.js";
import type {
  AgentConfig,
  CreateAgentRequest,
  CreateProjectRequest,
  DeleteAgentOptions,
  DeleteProjectOptions,
  SendMessageRequest,
  WsEnvelope,
} from "./types.js";

export interface RunServerOptions {
  host?: string;
  port?: number;
  dataDir?: string;
  webDir?: string;
}

export interface ServerHandle {
  server: Server;
  shutdown: () => Promise<void>;
}

/** Resolve the default web directory:
 *    - dev    (src/server/index.ts)  -> ../web   = src/web
 *    - built  (dist/server/index.js) -> ../web   = dist/web
 *  The post-build step copies src/web/ into dist/web/ so both paths resolve
 *  to real files on disk. */
function defaultWebDir(): string {
  const here = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(here), "..", "web");
}

export async function runServer(opts: RunServerOptions = {}): Promise<ServerHandle> {
  // Config resolution precedence (highest to lowest):
  //   1. Explicit `opts` from the caller (e.g. CLI --port flag)
  //   2. Environment variables (set by the host bootstrap or a parent shell)
  //   3. pirouette.toml (repo) + ~/.pirouette/config.toml (user)
  //   4. Built-in defaults inside getConfig / code below
  // The CLI is no longer responsible for bridging config → env; the server
  // reads the TOML directly so `npm run dev` and `pirouette server` inside
  // a host bootstrap behave identically given the same config file.
  const cfg = getConfig();

  // Default bind: 127.0.0.1. A host with bind_host="0.0.0.0" passes
  // PIROUETTE_HOST=0.0.0.0 (e.g. a container behind a docker -p mapping or a
  // host-level `tailscale serve`); local-dev and the default path get the
  // safer loopback bind. The remaining defense — Host header validation
  // below — is what protects against DNS rebinding regardless.
  const host = opts.host ?? process.env.PIROUETTE_HOST ?? "127.0.0.1";
  const port =
    opts.port ??
    (process.env.PIROUETTE_PORT ? Number(process.env.PIROUETTE_PORT) : cfg.defaults.port);
  const dataDir =
    opts.dataDir ??
    process.env.PIROUETTE_DATA_DIR ??
    path.join(process.cwd(), ".pirouette", "data");
  const stateDir = path.join(dataDir, "state");
  const webDir = opts.webDir ?? process.env.PIROUETTE_WEB_DIR ?? defaultWebDir();

  // Make config-derived defaults visible to AgentManager via env vars.
  // Explicit env vars always win over config.
  if (cfg.defaults.default_model && !process.env.PIROUETTE_DEFAULT_MODEL) {
    process.env.PIROUETTE_DEFAULT_MODEL = cfg.defaults.default_model;
  }
  if (
    cfg.defaults.default_thinking_level &&
    !process.env.PIROUETTE_DEFAULT_THINKING_LEVEL
  ) {
    process.env.PIROUETTE_DEFAULT_THINKING_LEVEL = cfg.defaults.default_thinking_level;
  }

  // Point `pru` at ourselves for everything spawned from this process —
  // notably the agents' bash tool, whose environment is inherited from the
  // server. Without it `pru list` / `pru handoff` inside an agent fail with
  // "No pirouette server URL" because the host-side config has no
  // `public_url` (that's a laptop-side setting). Always loopback: the
  // server is on the same box, and the bind address may be 0.0.0.0.
  if (!process.env.PIROUETTE_URL) {
    process.env.PIROUETTE_URL = `http://127.0.0.1:${port}`;
  }

  // ---- state + managers ----
  const stateManager = new StateManager(stateDir);
  const projectManager = new ProjectManager(stateManager, dataDir);
  const agentManager = new AgentManager(stateManager, projectManager, dataDir);
  const wsClients = new Set<WebSocket>();

  // Host commands: shell commands from the config that the dashboard can
  // run on the host without going through an agent. See host-commands.ts.
  const resolvedHostCommands = resolveHostCommands(cfg.defaults.host_commands);
  for (const w of resolvedHostCommands.warnings) console.error(`[pirouette] ${w}`);
  const hostCommands = new HostCommandRunner(resolvedHostCommands.commands);

  // Watches (`pru watch`): the server waits on a timer / command / PR and
  // messages the agent when it fires. Delivery resumes a stopped agent,
  // like POST /message does.
  // The dashboard marks agents that are waiting on a watch, so tell it
  // whenever the per-agent counts change.
  let sentWatchCounts = "{}";
  // `cmd` watches run in their own systemd scope so a restart doesn't kill
  // them. PIROUETTE_WATCH_SCOPE=0 turns that off.
  const watchScope = process.env.PIROUETTE_WATCH_SCOPE === "0" ? null : userScopeLauncher();
  console.log(
    watchScope
      ? "[watches] cmd watches run in their own systemd user scope and survive restarts"
      : "[watches] no systemd user instance: cmd watches die with the server",
  );
  const watchManager: WatchManager = new WatchManager({
    stateDir,
    scopeLauncher: watchScope,
    // PR watches also listen for GitHub's push events (`gh event listen`)
    // where the account has them. PIROUETTE_PR_EVENTS=0 turns that off.
    prListen: process.env.PIROUETTE_PR_EVENTS === "0" ? null : spawnPrListener,
    onChange: () => {
      const counts = watchManager.countByAgent();
      const serialised = JSON.stringify(counts);
      if (serialised === sentWatchCounts) return;
      sentWatchCounts = serialised;
      broadcast({ kind: "agent_watches", counts });
    },
    agentExists: (id) => agentManager.getAgent(id) !== undefined,
    deliver: async (agentId: string, msg: WatchMessage) => {
      if (!agentManager.isRunning(agentId)) await agentManager.resumeAgent(agentId);
      // sendMessage on an idle agent resolves only when the turn it starts
      // ends. Treat "no error within a few seconds" as delivered, and
      // keep logging anything after that, as POST /message does.
      const sent = agentManager.sendMessage(agentId, msg.text, {
        mode: msg.mode,
        watch: msg.watch,
        watchBody: msg.body,
      });
      const outcome = await Promise.race([
        sent.then(
          () => "ok" as const,
          (err: unknown) => err,
        ),
        new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 5000).unref()),
      ]);
      if (outcome !== "ok" && outcome !== "pending") throw outcome;
      if (outcome === "pending") {
        sent.catch((err) => console.error(`[watches] turn for ${agentId} failed: ${err}`));
      }
    },
  });

  // A bash command moved into the background (bash-background.ts) becomes
  // a cmd watch, so the agent hears when it exits.
  agentManager.setBashJobAdopter((agentId, job) => {
    const w = watchManager.adopt(agentId, {
      command: job.command,
      cwd: job.cwd,
      pid: job.pid,
      startedAt: job.startedAt,
      logPath: job.logPath,
      exitPath: job.exitPath,
      child: job.child,
    });
    return { watchId: w.id };
  });

  // Wire agent events → WebSocket broadcast
  agentManager.onEvent((agentId, event) => {
    const envelope: WsEnvelope = { kind: "agent_event", agentId, event };
    // Streaming deltas aren't logged: see handleAgentEvent.
    if (event.type !== "message_update") {
      console.log(`[ws] broadcast event: ${event.type} for ${agentId} → ${wsClients.size} client(s)`);
    }
    broadcast(envelope);
  });

  agentManager.onStateChange((agentId, state) => {
    console.log(`[ws] broadcast state_change: ${agentId} → ${state}`);
    broadcast({ kind: "agent_state_change", agentId, state });
  });

  // Bridge AgentManager → WS for envelopes that don't originate as
  // agent events: extension UI requests/cancels/notifies/statuses from
  // bound extensions (pirouette-ui-context.ts). Keeping the broadcast
  // sink one-way (AgentManager owns the pending-request map; the server
  // owns the socket set) keeps the dependency graph clean.
  agentManager.onWsBroadcast((envelope) => {
    broadcast(envelope);
  });

  // Dashboard updates that skip the restart (see ui-version.ts) reach open
  // tabs through this.
  const uiVersion = new UiVersionWatcher(webDir, (version) => {
    console.log(`[pirouette] dashboard files changed (ui version ${version})`);
    broadcast({ kind: "ui_version", version });
  });

  function broadcast(envelope: WsEnvelope): void {
    const payload = JSON.stringify(envelope);
    for (const ws of wsClients) {
      // readyState is a TOCTOU — the socket can die between this check
      // and the actual TCP write, and `ws.send` without a callback
      // re-throws send errors as an 'error' event. Always pass a
      // callback so failures become a logged warning instead of an
      // unhandled emit (which the connection-level 'error' listener
      // would also catch, but logging the send context is more useful).
      if (ws.readyState !== WebSocket.OPEN) continue;
      ws.send(payload, (err) => {
        if (err) {
          console.warn(
            `[ws] send failed for ${envelope.kind} (${(err as NodeJS.ErrnoException).code ?? "unknown"}): ${err.message}`,
          );
        }
      });
    }
  }

  // ---- helpers ----

  /** Agent IDs are 8-char UUID slices in practice. We accept lowercase
   *  alphanumerics and hyphens up to 64 chars to be forward-compatible.
   *  Any character outside this set is treated as a 404 — prevents log
   *  injection (newlines / ANSI sequences) and keeps Map keys clean. */
  const AGENT_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

  /** Validate + trim an incoming agent or project name. Rejects empty,
   *  too-long, or control-character-bearing values. The latter would
   *  otherwise corrupt server logs and could spoof structured log lines
   *  in tools that parse them. */
  function validateName(name: unknown): string {
    if (typeof name !== "string") throw new Error("name must be a string");
    const trimmed = name.trim();
    if (trimmed.length === 0) throw new Error("name cannot be empty");
    if (trimmed.length > 200) throw new Error("name too long (max 200 chars)");
    // \x00-\x1f covers control chars including \n, \r, \t, ESC, etc.
    // \x7f is DEL. Both are useless in legitimate names.
    if (/[\x00-\x1f\x7f]/.test(trimmed)) {
      throw new Error("name contains control characters");
    }
    return trimmed;
  }

  async function readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  function json(res: ServerResponse, status: number, body: unknown): void {
    // Same-origin only — dashboard is served from the same listener.
    // No `Access-Control-Allow-*` headers means cross-origin reads of
    // the response body are blocked by the browser, and JSON-content-type
    // POSTs from another origin fail their preflight.
    sendCompressible(res.req, res, status, { "content-type": "application/json" }, Buffer.from(JSON.stringify(body)));
  }

  function error(res: ServerResponse, status: number, message: string): void {
    json(res, status, { error: message });
  }

  const MIME_TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
  };

  const staticFiles = new StaticFileCache();

  async function serveStatic(req: IncomingMessage, res: ServerResponse, urlPath: string): Promise<boolean> {
    // Resolve the requested path under webDir. Use `path.resolve` (which
    // collapses `..` segments) plus a separator-aware `startsWith` so
    // sibling-prefix attacks (`/srv/web2/...` matching `/srv/web` prefix)
    // are rejected. The previous regex strip + plain `startsWith` was
    // a no-op on payloads like `/foo/../etc/passwd` because `path.normalize`
    // already collapsed the `..` before the regex saw it.
    const requested = urlPath === "/" ? "/index.html" : urlPath;
    const resolved = path.resolve(webDir, "." + requested);
    if (resolved !== webDir && !resolved.startsWith(webDir + path.sep)) {
      return false;
    }
    const ext = path.extname(resolved);
    // Cache policy for the dashboard. Pirouette is updated frequently
    // via `pru sync` and `pru sync --npm`, and aggressive browser
    // caching on app.js / transcript.js etc. has bitten users -- they
    // get the new index.html but the old JS, and event listeners for
    // newly-added UI elements never get attached. Send `no-cache` on
    // every response: forces a revalidating request on each load, which
    // the ETag turns into a 304 when nothing changed (cheap). Bodies are
    // cached in memory and served compressed; see http-body.ts.
    return staticFiles.serve(req, res, resolved, {
      "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
      "cache-control": "no-cache",
    });
  }

  /** Build the set of `Host` header values we accept. Anything else gets
   *  421 (Misdirected Request) without further routing. This is the
   *  primary defense against DNS rebinding: a malicious site that
   *  rebinds `evil.com` to `127.0.0.1` and tricks the browser into
   *  sending requests to us still has `Host: evil.com` (the attacker
   *  controls neither the browser's `Host` calculation nor the
   *  server's allowlist). */
  function getAllowedHosts(): Set<string> {
    const portStr = String(port);
    const allowed = new Set<string>([
      `localhost:${portStr}`,
      `127.0.0.1:${portStr}`,
    ]);
    // When binding 0.0.0.0 clients may also legitimately address us by the
    // host's bind IP. We can't enumerate every
    // possible source, so allow the actual bind host if it's not the
    // wildcard.
    if (host !== "0.0.0.0" && host !== "127.0.0.1") {
      allowed.add(`${host}:${portStr}`);
    }

    // Extra hostnames from the environment. Used for non-loopback access
    // paths (most commonly: a tailnet MagicDNS hostname when reaching
    // the dashboard directly without an SSH tunnel). The host's setup
    // plumbs the configured allowed_hosts in via PIROUETTE_ALLOWED_HOSTS.
    // Each entry may be `<host>` (we append the port) or `<host>:<port>`.
    const extras: string[] = [];
    const envExtras = process.env.PIROUETTE_ALLOWED_HOSTS;
    if (envExtras) {
      extras.push(...envExtras.split(",").map((s) => s.trim()).filter(Boolean));
    }
    for (const raw of extras) {
      if (raw.includes(":")) {
        // Explicit `<host>:<port>` — add as-is.
        allowed.add(raw);
      } else {
        // Bare hostname — add both portless and `:<configured_port>`
        // variants. Portless covers TLS proxies that terminate on default
        // ports (e.g. `tailscale serve --https=443` rewrites the Host
        // header to just the FQDN, no `:443`). The `:<port>` variant
        // covers direct connections to our listener at the non-default
        // pirouette port.
        allowed.add(raw);
        allowed.add(`${raw}:${portStr}`);
      }
    }

    // 0.0.0.0 bind: a fronting port-map / proxy can make this listener
    // reachable as the host's hostname or any IP, but we only
    // accept connections we can recognize — same-origin only.
    return allowed;
  }

  // ---- request routing ----
  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("content-security-policy", IMAGE_DOCUMENT_CSP);

    // Host header validation. Reject before any further processing so
    // we don't even read the body of a request we won't honor. Returns
    // 421 (Misdirected Request) per the spec; the body is intentionally
    // sparse to avoid leaking what's allowed.
    const hostHeader = req.headers.host ?? "";
    const allowed = getAllowedHosts();
    if (!allowed.has(hostHeader)) {
      res.writeHead(421, { "content-type": "text/plain" });
      res.end("misdirected request");
      return;
    }

    res.setHeader("content-security-policy", dashboardCsp(hostHeader));
    const url = new URL(req.url ?? "/", `http://${hostHeader}`);
    const pathname = url.pathname;

    // Same-origin design: refuse all cross-origin preflights outright.
    // A 405 with no Access-Control-Allow-* tells the browser "not
    // welcome", which is exactly the signal we want to give a malicious
    // tab attempting a non-simple POST.
    if (method === "OPTIONS") {
      res.writeHead(405);
      res.end();
      return;
    }

    if (method === "GET" && pathname === "/api/health") {
      json(res, 200, { ok: true, agents: agentManager.getAllAgents().length });
      return;
    }

    // List skills the shared ResourceLoader has discovered. Used by the
    // dashboard's slash-command autocomplete to surface `/skill:<name>`
    // entries; also handy for diagnosing "my skills aren't loading".
    if (method === "GET" && pathname === "/api/skills") {
      json(res, 200, { skills: agentManager.getSkills() });
      return;
    }

    // List slash commands registered by pi extensions (via
    // `pi.registerCommand`). Powers the dashboard's slash-command
    // autocomplete for things like `/cas-fast`, `/cas-okta` etc.
    // Returns an empty list when no agent is running -- see
    // `AgentManager.getExtensionCommands()` for why. Unknown slash
    // commands still dispatch correctly when typed; this endpoint only
    // affects autocomplete.
    if (method === "GET" && pathname === "/api/commands") {
      json(res, 200, { commands: agentManager.getExtensionCommands() });
      return;
    }

    // Upload a file to attach to a prompt. The raw bytes are the request
    // body and the original file name is the `name` query param; the file
    // is saved under <dataDir>/uploads/ and its absolute path returned, for
    // the client to reference in the message it sends. See uploads.ts.
    //
    // Requires `content-type: application/octet-stream`. That isn't a
    // CORS-safelisted type, so a cross-origin page can't send it without a
    // preflight — which we refuse (OPTIONS → 405) — and so can't fill the
    // disk with a plain form POST.
    if (method === "POST" && pathname === "/api/uploads") {
      const contentType = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      if (contentType !== "application/octet-stream") {
        error(res, 415, "upload body must be content-type application/octet-stream");
        return;
      }
      const name = url.searchParams.get("name") ?? "";
      if (!name || name.length > 1000) {
        error(res, 400, "name query param is required (max 1000 chars)");
        return;
      }
      try {
        const saved = await saveUpload(dataDir, name, req);
        json(res, 201, saved);
      } catch (err) {
        // Close the connection: the client may still be streaming a body
        // we've stopped reading (e.g. after a 413).
        res.setHeader("connection", "close");
        if (err instanceof UploadError) error(res, err.status, err.message);
        else error(res, 500, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (method === "GET" && pathname === "/api/agents") {
      const agents = agentManager.getAllAgents().map((a) => ({
        ...a,
        running: agentManager.isRunning(a.id),
      }));
      json(res, 200, { agents });
      return;
    }

    if (method === "POST" && pathname === "/api/agents") {
      try {
        const body = JSON.parse(await readBody(req)) as CreateAgentRequest;
        // `autoNameFrom` (the dashboard's bare `@ <message>`) lets the chat's
        // model pick the name; otherwise a name is required as before.
        const autoNameFrom =
          body.name == null && typeof body.autoNameFrom === "string" && body.autoNameFrom.trim()
            ? body.autoNameFrom
            : undefined;
        const name = autoNameFrom ? undefined : validateName(body.name);
        const projectName =
          body.projectName != null ? validateName(body.projectName) : undefined;
        // Cosmetic (it nests the chat in the sidebar), so a ref this server
        // doesn't know is dropped instead of failing the launch.
        const launcher =
          typeof body.launchedBy === "string" && body.launchedBy
            ? agentManager.resolveAgentRef(body.launchedBy)
            : null;
        if (body.message !== undefined && (typeof body.message !== "string" || !body.message.trim())) {
          error(res, 400, "message must be a non-empty string");
          return;
        }
        const sender = launcher && !("ambiguous" in launcher) ? launcher : null;
        let nestUnder = sender?.id ?? null;
        if (body.under != null) {
          if (typeof body.under !== "string" || !body.under) {
            error(res, 400, "under must be an agent id or name");
            return;
          }
          const under = agentManager.resolveAgentRef(body.under);
          if (!under || "ambiguous" in under) {
            error(res, 400, `under: ${under ? "ambiguous agent name, use the id" : "agent not found"}: ${body.under}`);
            return;
          }
          nestUnder = under.id;
        }
        const config = await agentManager.createAgent({
          name,
          nameFromMessage: autoNameFrom,
          projectName,
          model: body.model,
          thinkingLevel: body.thinkingLevel,
          launchedBy: nestUnder,
        });
        broadcast({ kind: "agent_created", agent: config });
        if (!body.message) {
          json(res, 201, config);
          return;
        }
        // Brief it in the same request, saving the launcher a second call
        // (for an agent, a whole model turn). Reply once the brief is
        // delivered; the turn it starts runs on without us.
        let briefError: string | undefined;
        try {
          const { turn } = await agentManager.dispatchMessage(config.id, body.message, {
            ...(sender ? { from: { id: sender.id, name: sender.name } } : {}),
          });
          turn.catch((err) => {
            console.error(`[server] first message to ${config.id} failed: ${err}`);
            broadcast({
              kind: "error",
              message: `Failed to send message to agent ${config.id}: ${err instanceof Error ? err.message : String(err)}`,
            });
          });
        } catch (err) {
          briefError = err instanceof Error ? err.message : String(err);
        }
        json(res, 201, {
          ...(agentManager.getAgent(config.id) ?? config),
          ...(briefError ? { briefError } : { briefed: true }),
        });
      } catch (err) {
        error(res, 400, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // ---- projects ----
    if (method === "GET" && pathname === "/api/projects") {
      json(res, 200, { projects: projectManager.getAllProjects() });
      return;
    }

    if (method === "POST" && pathname === "/api/projects") {
      try {
        const body = JSON.parse(await readBody(req)) as CreateProjectRequest;
        const name = validateName(body.name);
        const project = await projectManager.createProject({
          name,
          repoUrl: body.repoUrl,
        });
        broadcast({ kind: "project_created", project });
        json(res, 201, project);
      } catch (err) {
        // Distinguish "this name is already mid-creation" (transient,
        // 409) from generic creation failures (400). The UI's disable-on-
        // click guard should prevent users from hitting this, but curl
        // and concurrent-tabs scenarios still benefit.
        const code = (err as { code?: string }).code;
        const msg = err instanceof Error ? err.message : String(err);
        if (code === "PROJECT_IN_FLIGHT") {
          error(res, 409, msg);
        } else {
          error(res, 400, msg);
        }
      }
      return;
    }

    const projectMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
    if (projectMatch) {
      const name = decodeURIComponent(projectMatch[1]);
      if (method === "GET") {
        const project = projectManager.getProject(name);
        if (!project) {
          error(res, 404, "project not found");
          return;
        }
        json(res, 200, project);
        return;
      }
      if (method === "DELETE") {
        try {
          const qp = url.searchParams;
          const opts: DeleteProjectOptions = {
            deleteRepo: qp.get("deleteRepo") === "true",
            requireEmpty: qp.get("requireEmpty") !== "false",
          };
          await projectManager.removeProject({ name, ...opts });
          broadcast({ kind: "project_removed", projectName: name });
          json(res, 200, { removed: true });
        } catch (err) {
          error(res, 400, err instanceof Error ? err.message : String(err));
        }
        return;
      }
    }

    // ---- host commands ----
    if (method === "GET" && pathname === "/api/host-commands") {
      json(res, 200, { commands: hostCommands.list() });
      return;
    }
    const hostCommandMatch = pathname.match(/^\/api\/host-commands\/([a-z0-9-]+)(\/run|\/stop)?$/);
    if (hostCommandMatch) {
      const [, id, action] = hostCommandMatch;
      if (method === "GET" && !action) {
        const status = hostCommands.get(id);
        if (!status) error(res, 404, `No host command ${id}`);
        else json(res, 200, { command: status });
        return;
      }
      if (method === "POST" && action) {
        // Like /api/uploads: a JSON content type isn't CORS-safelisted, so
        // a cross-origin page can't send this without a preflight, which
        // we refuse. A plain cross-origin form POST can't start a command.
        const contentType = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
        if (contentType !== "application/json") {
          error(res, 415, "content-type must be application/json");
          return;
        }
        if (action === "/run") {
          const started = hostCommands.start(id);
          if (started === "unknown") error(res, 404, `No host command ${id}`);
          else if (started === "running") error(res, 409, `${id} is already running`);
          else {
            console.log(`[pirouette] host command started: ${id}`);
            json(res, 202, { command: started });
          }
          return;
        }
        if (!hostCommands.get(id)) {
          error(res, 404, `No host command ${id}`);
          return;
        }
        json(res, 200, { stopped: hostCommands.stop(id), command: hostCommands.get(id) });
        return;
      }
    }

    // ---- watches (pru watch) ----
    if (method === "GET" && pathname === "/api/watches") {
      json(res, 200, { watches: watchManager.list() });
      return;
    }
    const watchMatch = pathname.match(/^\/api\/watches\/(w\d+)$/);
    if (watchMatch && method === "DELETE") {
      if (!watchManager.cancel(watchMatch[1])) {
        error(res, 404, `No watch ${watchMatch[1]} (it may have fired already)`);
        return;
      }
      json(res, 200, { cancelled: watchMatch[1] });
      return;
    }

    const agentMatch = pathname.match(/^\/api\/agents\/([^/]+)(\/.*)?$/);
    if (agentMatch) {
      const ref = agentMatch[1];
      const sub = agentMatch[2] ?? "";

      // Reject control characters and absurd lengths up front. Mirror the
      // checks in `validateName` so accept-by-name doesn't widen the
      // attack surface beyond what create-agent already accepts.
      if (
        ref.length === 0 ||
        ref.length > 200 ||
        /[\x00-\x1f\x7f]/.test(ref)
      ) {
        error(res, 404, "Agent not found");
        return;
      }

      // Resolve id-or-name to a canonical agent. From here on we use the
      // resolved id so the underlying state-manager calls (which key by
      // id) always succeed if the agent exists. This is also where we
      // turn the long-standing silent-no-op bug into a 404 — previously,
      // `pru rm <name>` would return 200 OK while doing nothing.
      const resolved = agentManager.resolveAgentRef(ref);
      if (!resolved) {
        error(res, 404, "Agent not found");
        return;
      }
      if ("ambiguous" in resolved) {
        const list = resolved.matches
          .map((a) => `${a.id} (${a.projectName}/${a.name})`)
          .join(", ");
        error(
          res,
          409,
          `Ambiguous reference "${ref}" matches ${resolved.matches.length} agents: ${list}. Use the id.`,
        );
        return;
      }
      const agentId = resolved.id;

      // Defensive: the resolved id should always satisfy AGENT_ID_RE
      // (createAgent only emits 8-char hex ids), but if someone hand-edits
      // the state file we'd rather 404 than pass a weird id downstream.
      if (!AGENT_ID_RE.test(agentId)) {
        error(res, 404, "Agent not found");
        return;
      }

      if (method === "GET" && sub === "") {
        const agent = agentManager.getAgent(agentId);
        if (!agent) {
          error(res, 404, "Agent not found");
          return;
        }
        json(res, 200, { ...agent, running: agentManager.isRunning(agentId) });
        return;
      }

      if (method === "GET" && sub === "/messages") {
        const agent = agentManager.getAgent(agentId);
        if (!agent) {
          error(res, 404, "Agent not found");
          return;
        }
        const messages = agentManager.getMessages(agentId);
        json(res, 200, { messages });
        return;
      }

      // An image from the agent's history, by the content-addressed key the
      // history payload links to (see image-store.ts). Raster types only;
      // the key is a hash of the bytes, so the response never changes.
      const imageMatch = sub.match(/^\/images\/([a-f0-9]{32})$/);
      if (method === "GET" && imageMatch) {
        const image = agentManager.getHistoryImage(agentId, imageMatch[1]);
        if (!image) {
          error(res, 404, "Image not found");
          return;
        }
        const buf = Buffer.from(image.data, "base64");
        res.writeHead(200, {
          "content-type": image.mimeType,
          "content-length": String(buf.length),
          "cache-control": "private, max-age=31536000, immutable",
          "content-security-policy": IMAGE_DOCUMENT_CSP,
        });
        res.end(buf);
        return;
      }

      // Serve a file from inside the agent's worktree, by relative path.
      //
      // Used by the dashboard to render images that the agent references
      // inline (markdown `![](plots/foo.png)` or an inline-code path
      // mention) without making the
      // user open a tool result + click through. "Best-effort" -- only
      // serves whitelisted image MIME types, capped at 25 MB, with strict
      // path-traversal protection.
      //
      // Safety:
      //   - `path` is resolved against the agent's `worktreePath`.
      //   - lexical path must stay inside worktreePath. This is NOT a
      //     filesystem sandbox: symlinks may point outside the worktree.
      //   - only image extensions are served; everything else 415s.
      //   - 25 MB cap (well above what any chart we generate looks like).
      //   - no CORS headers; sandbox CSP isolates opened image documents.
      if (method === "GET" && sub === "/file") {
        const agent = agentManager.getAgent(agentId);
        if (!agent) {
          error(res, 404, "Agent not found");
          return;
        }
        const u = new URL(req.url ?? "/", "http://localhost");
        const relRaw = u.searchParams.get("path");
        if (!relRaw) {
          error(res, 400, "missing path");
          return;
        }
        // Reject absolute paths up front -- callers always pass relative.
        // path.resolve would otherwise happily escape worktreePath.
        if (path.isAbsolute(relRaw) || relRaw.includes("\u0000")) {
          error(res, 400, "path must be relative");
          return;
        }
        const root = path.resolve(agent.worktreePath);
        // path.resolve normalizes `..` segments. We then verify the
        // result still starts with root + sep (or equals root). This is
        // the standard traversal-prevention idiom.
        const resolved = path.resolve(root, relRaw);
        if (resolved !== root && !resolved.startsWith(root + path.sep)) {
          error(res, 403, "path escapes worktree");
          return;
        }
        const ext = path.extname(resolved).toLowerCase();
        const IMAGE_MIMES: Record<string, string> = {
          ".png": "image/png",
          ".jpg": "image/jpeg",
          ".jpeg": "image/jpeg",
          ".gif": "image/gif",
          ".webp": "image/webp",
          ".svg": "image/svg+xml",
          ".bmp": "image/bmp",
          ".ico": "image/x-icon",
        };
        const mime = IMAGE_MIMES[ext];
        if (!mime) {
          error(res, 415, `unsupported file type ${ext || "(none)"}`);
          return;
        }
        const MAX_BYTES = 25 * 1024 * 1024;
        try {
          const st = await stat(resolved);
          if (!st.isFile()) {
            error(res, 404, "not a regular file");
            return;
          }
          if (st.size > MAX_BYTES) {
            error(res, 413, `file too large (${st.size} > ${MAX_BYTES})`);
            return;
          }
          const buf = await readFile(resolved);
          res.writeHead(200, {
            "content-type": mime,
            "content-length": String(buf.length),
            "content-security-policy": IMAGE_DOCUMENT_CSP,
            // Short cache: assistant-referenced files can be regenerated
            // mid-conversation (e.g. an updated plot). 30s lets a single
            // page-load avoid double-fetching the same image without
            // pinning a stale version for long.
            "cache-control": "private, max-age=30",
          });
          res.end(buf);
        } catch (err) {
          const code = (err as { code?: string })?.code;
          if (code === "ENOENT") {
            error(res, 404, "file not found");
          } else {
            error(res, 500, err instanceof Error ? err.message : String(err));
          }
        }
        return;
      }

      // Live footer-style stats (tokens / context / compaction / model),
      // mirroring what pi's TUI footer shows. Returns 200 with a `stats`
      // field that's null for stopped agents (no live session).
      if (method === "GET" && sub === "/stats") {
        const agent = agentManager.getAgent(agentId);
        if (!agent) {
          error(res, 404, "Agent not found");
          return;
        }
        const stats = agentManager.getLiveStats(agentId);
        json(res, 200, { stats, running: agentManager.isRunning(agentId) });
        return;
      }

      // List of every model the registry knows about. Drives the model
      // picker dropdown in the agent header. Result is sorted by provider
      // then id and includes context-window + reasoning bits the UI needs.
      if (method === "GET" && sub === "/models") {
        const agent = agentManager.getAgent(agentId);
        if (!agent) {
          error(res, 404, "Agent not found");
          return;
        }
        const models = await agentManager.listAvailableModels();
        json(res, 200, { models, current: agent.model });
        return;
      }

      // Switch this agent to a different model. Persists on the agent
      // config so resumes pick it up; live session (if any) is reconfigured
      // via pi's `setModel()` so the next turn uses the new model.
      if (method === "POST" && sub === "/model") {
        try {
          const body = JSON.parse(await readBody(req)) as { model?: string };
          if (!body.model || typeof body.model !== "string") {
            error(res, 400, "model is required (e.g. \"hawk/claude-opus-4-7\")");
            return;
          }
          await agentManager.setAgentModel(agentId, body.model);
          json(res, 200, { ok: true, model: body.model });
        } catch (err) {
          error(res, 400, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      // Switch this agent's reasoning effort level. Mirror of /model:
      // persists on the config + reconfigures the live session via pi's
      // `setThinkingLevel()`. No-op on non-reasoning models.
      if (method === "POST" && sub === "/thinking-level") {
        try {
          const body = JSON.parse(await readBody(req)) as { level?: string };
          const allowed = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
          type ThinkingLevel = (typeof allowed)[number];
          if (
            !body.level ||
            typeof body.level !== "string" ||
            !(allowed as readonly string[]).includes(body.level)
          ) {
            error(
              res,
              400,
              `level must be one of: ${allowed.join(", ")} (got ${JSON.stringify(body.level)})`,
            );
            return;
          }
          await agentManager.setAgentThinkingLevel(agentId, body.level as ThinkingLevel);
          json(res, 200, { ok: true, level: body.level });
        } catch (err) {
          error(res, 400, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      // List of user messages in this agent's session that can serve as
      // fork points. UI uses this to render "fork from here" buttons.
      if (method === "GET" && sub === "/fork-points") {
        const agent = agentManager.getAgent(agentId);
        if (!agent) {
          error(res, 404, "Agent not found");
          return;
        }
        const points = agentManager.getForkPoints(agentId);
        json(res, 200, { points });
        return;
      }

      // Fork this agent into a new one. Optional `entryId` truncates the
      // forked session at that user message; optional `name` overrides the
      // default `<parent>-fork` slug.
      if (method === "POST" && sub === "/fork") {
        try {
          const body = JSON.parse(await readBody(req)) as {
            name?: string;
            entryId?: string;
          };
          // Validate name if provided (forkAgent generates a default
          // otherwise). Ditto entryId — it ends up in shell-adjacent
          // navigateTree calls so reject control characters.
          const name = body.name != null ? validateName(body.name) : undefined;
          const entryId = body.entryId;
          if (entryId != null && (typeof entryId !== "string" || /[\x00-\x1f\x7f]/.test(entryId))) {
            error(res, 400, "entryId contains control characters");
            return;
          }
          const child = await agentManager.forkAgent(agentId, { name, entryId });
          broadcast({ kind: "agent_created", agent: child });
          json(res, 201, child);
        } catch (err) {
          error(res, 400, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      if (method === "POST" && sub === "/message") {
        try {
          const body = JSON.parse(await readBody(req)) as SendMessageRequest;
          if (!body.message || typeof body.message !== "string") {
            error(res, 400, "message is required");
            return;
          }
          // Resolve the sender before touching the recipient, so a bad
          // `from` fails cleanly rather than half-delivering. The stored
          // name is the sender's name *now*; renames later don't rewrite
          // history, but the id in the header stays valid for replies.
          let from: { id: string; name: string } | undefined;
          if (body.from !== undefined) {
            if (typeof body.from !== "string" || !body.from) {
              error(res, 400, "from must be an agent id or name");
              return;
            }
            const sender = agentManager.resolveAgentRef(body.from);
            if (!sender) {
              error(res, 400, `Unknown sender agent "${body.from}"`);
              return;
            }
            if ("ambiguous" in sender) {
              error(res, 400, `Ambiguous sender "${body.from}"; use the agent id`);
              return;
            }
            from = { id: sender.id, name: sender.name };
          }
          if (!agentManager.isRunning(agentId)) {
            try {
              await agentManager.resumeAgent(agentId);
            } catch {
              error(res, 409, "Agent is not running and could not be resumed");
              return;
            }
          }
          // `mode` is optional; agent-manager defaults to "steer" during a
          // streaming turn (matches pi's TUI). UI can pass "followUp" to
          // queue without interrupting.
          const mode = body.mode === "followUp" ? "followUp" : "steer";
          // Validate + cap image attachments. Server-side enforcement so a
          // misbehaving / malicious client can't dump 100MB into the
          // session and bypass pi's own size handling. Cap mirrors typical
          // model-provider limits (Anthropic image attachments: 5MB per
          // image; we're generous here).
          let images: Array<{ data: string; mimeType: string }> | undefined;
          if (body.images !== undefined) {
            if (!Array.isArray(body.images)) {
              error(res, 400, "images must be an array");
              return;
            }
            const MAX_IMAGES = 8;
            const MAX_BASE64_LEN = 16 * 1024 * 1024; // ~12MB binary
            const ALLOWED_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
            if (body.images.length > MAX_IMAGES) {
              error(res, 400, `too many images (max ${MAX_IMAGES})`);
              return;
            }
            for (const [i, img] of body.images.entries()) {
              if (
                !img ||
                typeof img.data !== "string" ||
                typeof img.mimeType !== "string"
              ) {
                error(res, 400, `images[${i}]: must be {data: string, mimeType: string}`);
                return;
              }
              if (!ALLOWED_MIME.has(img.mimeType)) {
                error(
                  res,
                  400,
                  `images[${i}]: mimeType ${JSON.stringify(img.mimeType)} not in {png, jpeg, webp, gif}`,
                );
                return;
              }
              if (img.data.length > MAX_BASE64_LEN) {
                error(
                  res,
                  400,
                  `images[${i}]: data too large (max ${MAX_BASE64_LEN} base64 chars, ~12MB binary)`,
                );
                return;
              }
            }
            images = body.images;
          }
          agentManager.sendMessage(agentId, body.message, { mode, images, from }).catch((err) => {
            console.error(`[server] sendMessage error for ${agentId}: ${err}`);
            broadcast({
              kind: "error",
              message: `Failed to send message to agent ${agentId}: ${err instanceof Error ? err.message : String(err)}`,
            });
          });
          json(res, 202, { accepted: true });
        } catch (err) {
          error(res, 500, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      // Interrupt the agent's in-flight work (turn / compaction / bash)
      // WITHOUT tearing the session down -- the dashboard's Escape key and
      // the analogue of Escape in pi's TUI. Contrast with /stop, which
      // disposes the session and parks the agent until it's resumed.
      //
      // Returns the queued steering/follow-up messages that were dropped so
      // the client can restore them into the composer (pi's TUI does the
      // same). 409 if the agent isn't running -- there's nothing to cancel
      // and, unlike /message, we deliberately do NOT auto-resume it.
      if (method === "POST" && sub === "/interrupt") {
        if (!agentManager.isRunning(agentId)) {
          error(res, 409, "Agent is not running");
          return;
        }
        try {
          const result = await agentManager.interruptAgent(agentId);
          json(res, 200, result);
        } catch (err) {
          error(res, 500, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      // Drop one queued steering / follow-up message (the × on a queue chip
      // in the dashboard). `index` + `text` name the message as the client
      // last saw it; 409 if it has since been delivered or the queue moved.
      if (method === "POST" && sub === "/queue/remove") {
        if (!agentManager.isRunning(agentId)) {
          error(res, 409, "Agent is not running");
          return;
        }
        try {
          const body = JSON.parse(await readBody(req)) as {
            kind?: unknown;
            index?: unknown;
            text?: unknown;
          };
          if (body.kind !== "steering" && body.kind !== "followUp") {
            error(res, 400, 'kind must be "steering" or "followUp"');
            return;
          }
          if (typeof body.index !== "number" || !Number.isInteger(body.index) || body.index < 0) {
            error(res, 400, "index must be a non-negative integer");
            return;
          }
          if (typeof body.text !== "string") {
            error(res, 400, "text is required");
            return;
          }
          const queue = agentManager.removeQueuedMessage(agentId, body.kind, body.index, body.text);
          json(res, 200, queue);
        } catch (err) {
          if (err instanceof QueuedMessageGoneError) {
            error(res, 409, err.message);
          } else if (err instanceof SyntaxError) {
            error(res, 400, "Invalid JSON body");
          } else {
            error(res, 500, err instanceof Error ? err.message : String(err));
          }
        }
        return;
      }

      // Remove one item from the agent's summary (the dashboard's ✕ on a
      // block). `text` is the block's quote source; see
      // AgentNeedsStore.removeBlock.
      if (method === "POST" && sub === "/summary/remove") {
        let body: { text?: unknown };
        try {
          body = JSON.parse(await readBody(req)) as { text?: unknown };
        } catch {
          error(res, 400, "Invalid JSON body");
          return;
        }
        if (typeof body.text !== "string" || body.text.trim() === "" || body.text.length > 64 * 1024) {
          error(res, 400, "text is required");
          return;
        }
        try {
          if (await agentManager.summary.removeBlock(agentId, body.text)) json(res, 200, { removed: true });
          else error(res, 409, "That item is no longer in the summary");
        } catch (err) {
          error(res, 500, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      // Bash commands running in a tool call right now (GET), or move them
      // into the background so the tool call returns and the agent can
      // take the next message (POST; `pru bg`, the dashboard). Each one
      // becomes a watch that messages the agent when it exits.
      if (sub === "/bash" && (method === "GET" || method === "POST")) {
        if (!agentManager.isRunning(agentId)) {
          error(res, 409, "Agent is not running");
          return;
        }
        if (method === "GET") {
          json(res, 200, { running: agentManager.runningBashCommands(agentId) });
          return;
        }
        const running = agentManager.runningBashCommands(agentId);
        const result = agentManager.backgroundBashCommands(agentId);
        json(res, 200, { ...result, commands: running });
        return;
      }

      if (method === "POST" && sub === "/stop") {
        try {
          await agentManager.stopAgent(agentId);
          json(res, 200, { stopped: true });
        } catch (err) {
          error(res, 500, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      if (method === "POST" && sub === "/resume") {
        try {
          await agentManager.resumeAgent(agentId);
          json(res, 200, { resumed: true });
        } catch (err) {
          error(res, 500, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      // Manual context compaction. Body fields (all optional):
      //   instructions  custom summarisation guidance for pi.session.compact()
      //   afterTurn     wait for the current turn to end instead of aborting
      //                 it (what `pru compact` uses, so an agent can compact
      //                 itself from inside a tool call)
      //   message       sent as a new turn once compaction finishes
      // The compaction itself happens asynchronously and emits
      // compaction_start / compaction_end events; we accept-and-return.
      if (method === "POST" && sub === "/compact") {
        try {
          const rawBody = await readBody(req).catch(() => "");
          let instructions: string | undefined;
          let afterTurn = false;
          let continueMessage: string | undefined;
          if (rawBody) {
            try {
              const parsed = JSON.parse(rawBody) as {
                instructions?: string;
                afterTurn?: boolean;
                message?: string;
              };
              if (typeof parsed.instructions === "string" && parsed.instructions.trim()) {
                instructions = parsed.instructions.trim();
              }
              afterTurn = parsed.afterTurn === true;
              if (typeof parsed.message === "string" && parsed.message.trim()) {
                continueMessage = parsed.message.trim();
              }
            } catch {
              // ignore body parse errors; treat as no instructions
            }
          }
          if (!agentManager.isRunning(agentId)) {
            error(res, 409, "Agent is not running");
            return;
          }
          if (afterTurn && agentManager.hasPendingCompaction(agentId)) {
            error(res, 409, "A compaction is already queued for this agent");
            return;
          }
          const deferred = afterTurn && agentManager.isBusy(agentId);
          // Fire-and-forget: compaction can take seconds (LLM call), and a
          // deferred one waits out the rest of the turn. We surface
          // progress via compaction_start / compaction_end events.
          agentManager.compactAgent(agentId, instructions, { afterTurn, continueMessage }).catch((err) => {
            console.error(`[server] compactAgent error for ${agentId}: ${err}`);
            broadcast({
              kind: "error",
              message: `Compaction failed for agent ${agentId}: ${err instanceof Error ? err.message : String(err)}`,
            });
          });
          json(res, 202, { accepted: true, deferred });
        } catch (err) {
          error(res, 500, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      // Hand this agent's work over to a fresh agent in the same worktree:
      // successor starts with an empty context, this agent gets archived
      // and (after a grace period) stopped. Optional `message` is the
      // briefing sent to the successor as its first turn; optional `name`
      // overrides the default `<parent>-<n+1>`.
      //
      // Usually called by the outgoing agent itself, mid-tool-call, which
      // is why the parent's teardown is deferred rather than awaited here.
      if (method === "POST" && sub === "/handoff") {
        try {
          const rawBody = await readBody(req).catch(() => "");
          let body: { name?: string; message?: string } = {};
          if (rawBody) {
            try {
              body = JSON.parse(rawBody) as { name?: string; message?: string };
            } catch {
              error(res, 400, "body must be JSON");
              return;
            }
          }
          const name = body.name != null ? validateName(body.name) : undefined;
          if (body.message != null && typeof body.message !== "string") {
            error(res, 400, "message must be a string");
            return;
          }
          const successor = await agentManager.handoffAgent(agentId, {
            name,
            message: body.message,
          });
          // Whatever the outgoing agent was waiting on now wakes its successor.
          const moved = watchManager.reassign(agentId, successor.id);
          if (moved) console.log(`[watches] moved ${moved} watch(es) ${agentId} → ${successor.id}`);
          broadcast({ kind: "agent_created", agent: successor });
          json(res, 201, successor);
        } catch (err) {
          error(res, 400, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      // Roll the chat back to just before an earlier message, in place:
      // the way out of a turn the provider refused. Body: { beforeTs? } —
      // the `ts` of a transcript row; the target is the last turn-starting
      // message at or before it (default: the last one in the chat).
      // Returns that message's text so the client can restore it into the
      // composer.
      if (method === "POST" && sub === "/rollback") {
        try {
          const raw = await readBody(req);
          const body = (raw.trim() ? JSON.parse(raw) : {}) as { beforeTs?: unknown };
          if (body.beforeTs != null && (typeof body.beforeTs !== "number" || !Number.isFinite(body.beforeTs))) {
            error(res, 400, "beforeTs must be a number");
            return;
          }
          const result = await agentManager.rollbackAgent(agentId, {
            ...(typeof body.beforeTs === "number" ? { beforeTs: body.beforeTs } : {}),
          });
          broadcast({ kind: "agent_rolled_back", agentId });
          json(res, 200, { ok: true, ...result });
        } catch (err) {
          error(res, 400, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      // Discard the current session and start a fresh one. Same agent, same
      // worktree, no conversation history. Broadcasts agent_session_reset so
      // every connected client clears its cached transcript.
      if (method === "POST" && sub === "/new") {
        try {
          await agentManager.newSession(agentId);
          broadcast({ kind: "agent_session_reset", agentId });
          json(res, 200, { reset: true });
        } catch (err) {
          error(res, 500, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      // Rename a chat. Body: { name: string }. Display-only -- the id,
      // worktree, branch and session dir are all derived from the name at
      // creation time and deliberately stay as they are, so renaming is
      // cheap and safe mid-turn. Broadcasts the same `agent_updated`
      // envelope as /archive, which clients already merge into their
      // local record.
      if (method === "POST" && sub === "/rename") {
        try {
          const rawBody = await readBody(req).catch(() => "");
          let body: { name?: unknown } = {};
          if (rawBody) {
            try {
              body = JSON.parse(rawBody) as { name?: unknown };
            } catch {
              error(res, 400, "body must be JSON");
              return;
            }
          }
          const name = validateName(body.name);
          const updated = agentManager.renameAgent(agentId, name);
          if (!updated) {
            error(res, 404, "Agent not found");
            return;
          }
          broadcast({
            kind: "agent_updated",
            agentId,
            agent: { ...updated, running: agentManager.isRunning(agentId) },
          });
          json(res, 200, updated);
        } catch (err) {
          error(res, 400, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      // Move a chat under another agent in the sidebar, or to the top level.
      // Body: { launchedBy: string | null } (an agent id or name). Display
      // only; see AgentManager.setLauncher.
      if (method === "POST" && sub === "/launcher") {
        try {
          let body: { launchedBy?: unknown } = {};
          try {
            body = JSON.parse((await readBody(req)) || "{}") as { launchedBy?: unknown };
          } catch {
            error(res, 400, "body must be JSON");
            return;
          }
          let launcherId: string | null = null;
          if (body.launchedBy !== null) {
            if (typeof body.launchedBy !== "string" || !body.launchedBy) {
              error(res, 400, "launchedBy must be an agent id or name, or null for the top level");
              return;
            }
            const launcher = agentManager.resolveAgentRef(body.launchedBy);
            if (!launcher) {
              error(res, 400, `agent not found: ${body.launchedBy}`);
              return;
            }
            if ("ambiguous" in launcher) {
              error(res, 400, `ambiguous agent name ${body.launchedBy}; use the id`);
              return;
            }
            launcherId = launcher.id;
          }
          const updated = agentManager.setLauncher(agentId, launcherId);
          if (!updated) {
            error(res, 404, "Agent not found");
            return;
          }
          broadcast({
            kind: "agent_updated",
            agentId,
            agent: { ...updated, running: agentManager.isRunning(agentId) },
          });
          json(res, 200, updated);
        } catch (err) {
          error(res, 400, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      // Ask open dashboards to raise a desktop notification on this
      // agent's behalf (`pru notify`). Body: { body, title?, url? }; see
      // agent-notify.ts. Nothing is stored: a dashboard that isn't open
      // when this fires never sees it.
      // Watches on this agent: list, or create one (see watches.ts).
      if (method === "GET" && sub === "/watches") {
        json(res, 200, { watches: watchManager.list(agentId) });
        return;
      }
      if (method === "POST" && sub === "/watches") {
        let raw: unknown;
        try {
          raw = JSON.parse(await readBody(req));
        } catch {
          error(res, 400, "body must be valid JSON");
          return;
        }
        const parsed = parseWatchRequest(raw);
        if (!parsed.ok) {
          error(res, 400, parsed.error);
          return;
        }
        // `createdBy` arrives as an agent ref (id or name), like `from`.
        let createdBy: string | null = null;
        if (parsed.value.createdBy) {
          const setter = agentManager.resolveAgentRef(parsed.value.createdBy);
          if (!setter || "ambiguous" in setter) {
            error(res, 400, `Unknown or ambiguous agent "${parsed.value.createdBy}" in createdBy`);
            return;
          }
          createdBy = setter.id;
        }
        const agent = agentManager.getAgent(agentId);
        try {
          const watch = await watchManager.create(agentId, {
            ...parsed.value,
            createdBy,
            cwd: parsed.value.cwd ?? agent?.worktreePath ?? null,
          });
          json(res, 201, watch);
        } catch (err) {
          error(res, 400, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      if (method === "POST" && sub === "/notify") {
        const agent = agentManager.getAgent(agentId);
        if (!agent) {
          error(res, 404, "Agent not found");
          return;
        }
        let raw: unknown;
        try {
          raw = JSON.parse(await readBody(req));
        } catch {
          error(res, 400, "body must be valid JSON");
          return;
        }
        const parsed = parseNotifyRequest(raw, agent.name);
        if (!parsed.ok) {
          error(res, 400, parsed.error);
          return;
        }
        broadcast({ kind: "agent_notify", agentId, ...parsed.notification });
        json(res, 200, { delivered: wsClients.size });
        return;
      }

      // Archive / unarchive an agent. Archived agents stay on disk and
      // remain fully functional; the dashboard just hides them from the
      // default listing so long-running / finished chats can be tucked
      // away. Body: { archived: boolean } (defaults to true). Archiving
      // takes every agent nested under this one along, and the response
      // lists those in `nested`; unarchiving affects only this one.
      if (method === "POST" && sub === "/archive") {
        try {
          if (!agentManager.getAgent(agentId)) {
            error(res, 404, "Agent not found");
            return;
          }
          const rawBody = await readBody(req).catch(() => "");
          let archived = true;
          if (rawBody) {
            try {
              const parsed = JSON.parse(rawBody);
              if (typeof parsed.archived === "boolean") archived = parsed.archived;
            } catch {
              /* ignore bad body; default to archiving */
            }
          }
          let changed: AgentConfig[];
          if (archived) {
            changed = agentManager.archiveTree(agentId);
          } else {
            agentManager.setArchived(agentId, false);
            const updated = agentManager.getAgent(agentId);
            changed = updated ? [updated] : [];
          }
          for (const agent of changed) {
            broadcast({
              kind: "agent_updated",
              agentId: agent.id,
              agent: { ...agent, running: agentManager.isRunning(agent.id) },
            });
          }
          const nested = changed
            .filter((agent) => agent.id !== agentId)
            .map(({ id, name }) => ({ id, name }));
          json(res, 200, { archived, nested });
        } catch (err) {
          error(res, 500, err instanceof Error ? err.message : String(err));
        }
        return;
      }
      if (method === "DELETE" && sub === "") {
        try {
          const qp = url.searchParams;
          const deleteOpts: DeleteAgentOptions = {
            deleteWorktree: qp.get("deleteWorktree") === "true",
            deleteSessions: qp.get("deleteSessions") === "true",
          };
          const rawBody = await readBody(req).catch(() => "");
          if (rawBody) {
            try {
              const parsed = JSON.parse(rawBody) as DeleteAgentOptions;
              if (typeof parsed.deleteWorktree === "boolean")
                deleteOpts.deleteWorktree = parsed.deleteWorktree;
              if (typeof parsed.deleteSessions === "boolean")
                deleteOpts.deleteSessions = parsed.deleteSessions;
            } catch {
              /* ignore bad body */
            }
          }
          await agentManager.removeAgent(agentId, deleteOpts);
          watchManager.cancelForAgent(agentId);
          broadcast({ kind: "agent_removed", agentId });
          json(res, 200, { removed: true, ...deleteOpts });
        } catch (err) {
          error(res, 500, err instanceof Error ? err.message : String(err));
        }
        return;
      }
    }

    if (method === "GET") {
      const served = await serveStatic(req, res, pathname);
      if (served) return;
    }

    error(res, 404, "Not found");
  }

  // ---- HTTP + WebSocket server ----
  const server = createServer(async (req, res) => {
    try {
      await handleRequest(req, res);
    } catch (err) {
      console.error("[server] unhandled error:", err);
      if (!res.headersSent) error(res, 500, "Internal server error");
    }
  });

  // WS upgrades go through their own validation. Browsers always send
  // an `Origin` header on WS upgrades; mismatched Origin (cross-origin
  // attempt to attach to our event stream) is rejected here. We also
  // re-check `Host` for symmetry with the HTTP path.
  const wss = new WebSocketServer({
    server,
    path: "/ws",
    verifyClient: (info, cb) => {
      const allowed = getAllowedHosts();
      const hostHeader = info.req.headers.host ?? "";
      if (!allowed.has(hostHeader)) {
        cb(false, 421, "misdirected request");
        return;
      }
      const originHeader = info.req.headers.origin;
      if (originHeader != null) {
        // Origin is `<scheme>://<host>` (no path). Compare against
        // both http and https for the allowed hosts. The dashboard
        // is currently served HTTP only; once HTTPS lands the same
        // allowlist applies for `https://`.
        const okOrigins = new Set<string>();
        for (const h of allowed) {
          okOrigins.add(`http://${h}`);
          okOrigins.add(`https://${h}`);
        }
        if (!okOrigins.has(originHeader)) {
          cb(false, 403, "forbidden origin");
          return;
        }
      }
      cb(true);
    },
  });
  wss.on("connection", (ws: WebSocket) => {
    wsClients.add(ws);
    console.log(`[ws] client connected (${wsClients.size} total)`);

    // Local helper: ws.send with a callback so a transient EPIPE during
    // the initial state prime (client closed the tab between accept and
    // the first frames) becomes a logged warning instead of an
    // unhandled 'error' event. The connection-level 'error' listener
    // below also catches it, but this localizes the diagnosis.
    const safeSend = (envelope: WsEnvelope) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify(envelope), (err) => {
        if (err) {
          console.warn(
            `[ws] prime send failed for ${envelope.kind} (${(err as NodeJS.ErrnoException).code ?? "unknown"}): ${err.message}`,
          );
        }
      });
    };

    // Prime the client with the full state so it doesn't have to make
    // follow-up REST calls on first load.
    const agents = agentManager.getAllAgents().map((a) => ({
      ...a,
      running: agentManager.isRunning(a.id),
    }));
    safeSend({ kind: "agents_list", agents } satisfies WsEnvelope);
    safeSend({
      kind: "projects_list",
      projects: projectManager.getAllProjects(),
    } satisfies WsEnvelope);
    safeSend({ kind: "agent_watches", counts: watchManager.countByAgent() } satisfies WsEnvelope);
    const ui = uiVersion.current();
    if (ui) safeSend({ kind: "ui_version", version: ui } satisfies WsEnvelope);

    // Prime the fast-mode badge so a freshly-loaded / reconnected client
    // shows the ⚡ state immediately instead of waiting for the next turn to
    // re-broadcast it.
    safeSend({
      kind: "fast_mode",
      snapshot: agentManager.getFastModeSnapshot(),
    } satisfies WsEnvelope);

    // Replay any pending extension UI requests to the joining client so
    // a refresh — or the case where the user has 0 browsers open at the
    // instant an extension fires AskUserQuestion — recovers cleanly. The
    // model stays blocked inside canUseTool until *somebody* answers
    // (intentional; users do walk away for hours), so replaying on
    // reconnect is the right recovery story. First-response-wins still
    // applies across multiple tabs.
    for (const pending of agentManager.snapshotAllPending()) {
      safeSend({
        kind: "extension_ui_request",
        agentId: pending.agentId,
        request: pending.request,
      } satisfies WsEnvelope);
    }

    // Same for extension widgets (setWidget): they're set once, early in
    // a session, and then only when their content changes — so a client
    // that joins later would otherwise show an empty strip until the
    // next update.
    for (const { agentId, widget } of agentManager.snapshotAllWidgets()) {
      safeSend({
        kind: "extension_ui_widget",
        agentId,
        widgetKey: widget.key,
        widget,
      } satisfies WsEnvelope);
    }

    for (const needs of agentManager.needs.snapshot()) {
      safeSend({ kind: "agent_needs", ...needs } satisfies WsEnvelope);
    }
    for (const summary of agentManager.summary.snapshot()) {
      safeSend({ kind: "agent_summary", ...summary } satisfies WsEnvelope);
    }

    ws.on("message", (raw) => {
      // We accept very small JSON payloads — the only inbound kinds are
      // user dialog answers. Cap the body size defensively so a hostile
      // client can't memory-bomb us, and ignore anything that isn't a
      // well-formed envelope. (The WS upgrade itself is already
      // origin-gated; this is defense in depth.)
      let text: string;
      if (typeof raw === "string") {
        text = raw;
      } else if (Buffer.isBuffer(raw)) {
        text = raw.toString("utf8");
      } else if (Array.isArray(raw)) {
        text = Buffer.concat(raw as Buffer[]).toString("utf8");
      } else {
        text = String(raw);
      }
      if (text.length > 64 * 1024) {
        console.warn(`[ws] dropping oversize client message (${text.length} bytes)`);
        return;
      }
      let env: unknown;
      try {
        env = JSON.parse(text);
      } catch {
        console.warn(`[ws] dropping non-JSON client message`);
        return;
      }
      if (!env || typeof env !== "object" || !("kind" in env)) {
        console.warn(`[ws] dropping client message with no 'kind'`);
        return;
      }
      const kind = (env as { kind?: unknown }).kind;
      if (kind === "extension_ui_response") {
        const e = env as { agentId?: unknown; requestId?: unknown; value?: unknown };
        if (typeof e.agentId !== "string" || typeof e.requestId !== "string") {
          console.warn(`[ws] dropping extension_ui_response: bad agentId/requestId`);
          return;
        }
        // Coerce value into the documented shape per dialog method.
        // The AgentManager re-validates against the pending entry; here
        // we just reject obvious garbage (objects with nested fields).
        const v = e.value;
        const valueOk =
          typeof v === "string" ||
          typeof v === "boolean" ||
          (Array.isArray(v) && v.every((x) => typeof x === "string"));
        if (!valueOk) {
          console.warn(`[ws] dropping extension_ui_response: value type unexpected`);
          return;
        }
        agentManager.resolveUIResponse(
          e.agentId,
          e.requestId,
          v as string | string[] | boolean,
        );
        return;
      }
      if (kind === "extension_ui_cancel") {
        const e = env as { agentId?: unknown; requestId?: unknown };
        if (typeof e.agentId !== "string" || typeof e.requestId !== "string") {
          console.warn(`[ws] dropping extension_ui_cancel: bad agentId/requestId`);
          return;
        }
        agentManager.cancelUIRequest(e.agentId, e.requestId, "client cancelled via WS");
        return;
      }
      console.warn(`[ws] dropping client message with unknown kind: ${String(kind)}`);
    });

    ws.on("close", () => {
      wsClients.delete(ws);
      console.log(`[ws] client disconnected (${wsClients.size} total)`);
    });

    // Without this listener, EPIPE/ECONNRESET on the underlying socket
    // (peer disappears mid-send: tab closed, laptop sleeps, Tailscale
    // hiccup) bubbles up as an unhandled 'error' event on the WebSocket
    // and crashes the whole Node process — Node's EventEmitter rule
    // throws when 'error' has no listeners. We log + drop the client
    // and let the existing 'close' path (which `ws` always fires after
    // an error) finish the cleanup if it hasn't already.
    ws.on("error", (err) => {
      console.warn(
        `[ws] client error (${(err as NodeJS.ErrnoException).code ?? "unknown"}): ${(err as Error).message}`,
      );
      wsClients.delete(ws);
      try {
        ws.terminate();
      } catch {
        // already dead
      }
    });
  });

  // ---- startup ----
  console.log("[pirouette] starting...");
  console.log(`[pirouette] data dir: ${dataDir}`);
  console.log(`[pirouette] web dir: ${webDir}`);

  // Belt-and-suspenders: even with per-socket 'error' handlers, future
  // code may attach a callback-less write to some other Socket/Stream
  // (an agent subprocess pipe, an HTTP response, a child WS) and that
  // unhandled EPIPE would still kill the whole process — taking every
  // long-running agent session with it. Log and keep going. We attach
  // these once at server boot; idempotent under hot-reload because
  // installServer is only called from main().
  process.on("uncaughtException", (err) => {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPIPE" || code === "ECONNRESET") {
      console.warn(`[pirouette] swallowed transient ${code}: ${err.message}`);
      return;
    }
    console.error(`[pirouette] uncaughtException:`, err);
  });
  process.on("unhandledRejection", (reason) => {
    console.error(`[pirouette] unhandledRejection:`, reason);
  });

  await stateManager.load();
  console.log(
    `[pirouette] loaded state: ${agentManager.getAllAgents().length} agent(s), ` +
      `${projectManager.getAllProjects().length} project(s)`,
  );

  // Ensure the default `scratchpad` project exists so `pru launch` with no
  // --project flag always has a target. Idempotent on subsequent boots.
  await projectManager.ensureDefaultProject();
  // Surface any orphaned repo dirs (state-less leftovers from previous
  // crashed creates). Non-fatal; user can rm or rename to recover.
  await projectManager.warnAboutOrphanedRepos();

  // Before agents resume, so their first writes to the needs file are seen.
  try {
    await agentManager.needs.start();
  } catch (err) {
    console.error(`[pirouette] needs panel disabled: ${err instanceof Error ? err.message : err}`);
  }
  try {
    await agentManager.summary.start();
  } catch (err) {
    console.error(`[pirouette] summary panel disabled: ${err instanceof Error ? err.message : err}`);
  }
  await agentManager.resumeAll();
  await watchManager.start();
  await uiVersion.start();

  await new Promise<void>((resolve) => {
    server.listen(port, host, () => {
      console.log(`[pirouette] listening on http://${host}:${port}`);
      resolve();
    });
  });

  const shutdown = async () => {
    console.log("\n[pirouette] shutting down...");
    await watchManager.stop();
    uiVersion.stop();
    agentManager.needs.stop();
    agentManager.summary.stop();
    hostCommands.stopAll();
    await agentManager.shutdown();
    for (const ws of wsClients) ws.close();
    wss.close();
    server.close();
  };

  return { server, shutdown };
}

// ---- direct-execution entry point --------------------------------------
// When run as a script (e.g. `tsx src/server/index.ts`), this block fires.
// When imported (e.g. from the CLI), `runServer()` is a no-op until the
// caller invokes it.
const isMain =
  import.meta.url === `file://${process.argv[1]}` ||
  import.meta.url.endsWith(process.argv[1] ?? "");

if (isMain) {
  runServer()
    .then(({ shutdown }) => {
      // Mirror the production entry point (src/cli/commands/server.ts):
      // guard against double signals and enforce a hard exit deadline so a
      // wedged shutdown can't hang the process.
      let shuttingDown = false;
      const onExit = async (signal: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`\n[pirouette] received ${signal}, shutting down...`);
        const forceExit = setTimeout(() => process.exit(0), 25_000);
        if (typeof forceExit.unref === "function") forceExit.unref();
        try {
          await shutdown();
        } catch (err) {
          console.error("[pirouette] error during shutdown:", err);
        } finally {
          clearTimeout(forceExit);
          process.exit(0);
        }
      };
      process.on("SIGINT", () => onExit("SIGINT"));
      process.on("SIGTERM", () => onExit("SIGTERM"));
    })
    .catch((err) => {
      console.error("[pirouette] fatal:", err);
      process.exit(1);
    });
}
