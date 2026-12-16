/** pru launch <name> — create a new agent via the server API.
 *
 *  Agents always belong to a project. `--project <name>` picks an existing
 *  project; if omitted the default `scratchpad` project is used. To work
 *  against a specific repo, create a project first with `pru project add`.
 *
 *  Run from inside a pirouette agent, the new agent is recorded as launched
 *  by that agent, and the dashboard nests it under its launcher.
 *  `--under <agent>` nests it under another agent instead, e.g. when a
 *  captain starts crew that will work for a different captain.
 *
 *  `--message` / `--message-file` briefs the new agent in the same request,
 *  instead of a separate `pru send`: from inside an agent it arrives signed
 *  by that agent, as `pru send` would send it. The command returns once the
 *  new agent has the brief and its first turn has started.
 */
import { readFileSync } from "node:fs";

import { apiPost } from "../api.js";
import { selfAgentRef } from "./handoff.js";

export interface LaunchOptions {
  project?: string;
  model?: string;
  thinking?: string;
  message?: string;
  messageFile?: string;
  under?: string;
}

/** Request body for POST /api/agents. Split out for tests. */
export function buildLaunchBody(
  name: string,
  opts: LaunchOptions,
  env: NodeJS.ProcessEnv = process.env,
  message?: string,
): Record<string, string | undefined> {
  const launchedBy = selfAgentRef(env);
  return {
    name,
    projectName: opts.project,
    model: opts.model,
    thinkingLevel: opts.thinking,
    ...(launchedBy ? { launchedBy } : {}),
    ...(opts.under ? { under: opts.under } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

export async function launch(name: string, opts: LaunchOptions): Promise<void> {
  let message = opts.message;
  if (opts.messageFile) {
    if (message !== undefined) {
      console.error("✗ pass the message either with --message or with --message-file, not both");
      process.exit(1);
    }
    try {
      message = readFileSync(opts.messageFile, "utf8");
    } catch (err) {
      console.error(`✗ could not read ${opts.messageFile}: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
  }
  if (message !== undefined && !message.trim()) {
    console.error("✗ the message is empty");
    process.exit(1);
  }
  try {
    const agent = await apiPost("/api/agents", buildLaunchBody(name, opts, process.env, message));
    const a = agent as Record<string, unknown>;
    console.log(`✓ agent created: ${a.name} (${a.id})`);
    console.log(`  project: ${a.projectName}`);
    if (a.branchName) console.log(`  branch:  ${a.branchName}`);
    console.log(`  workdir: ${a.worktreePath}`);
    console.log(`  state:   ${a.state}`);
    if (a.briefError) {
      console.error(`✗ the agent was created but did not take the message: ${a.briefError}`);
      console.error(`  resend it with: pru send ${a.id} ...`);
      process.exit(1);
    }
    if (a.briefed) console.log(`  message delivered; its first turn has started`);
  } catch (err) {
    console.error(`✗ failed to create agent: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}
