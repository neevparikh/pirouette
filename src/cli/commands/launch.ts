/** pru launch <name> — create a new agent via the server API.
 *
 *  Agents always belong to a project. `--project <name>` picks an existing
 *  project; if omitted the default `scratchpad` project is used. To work
 *  against a specific repo, create a project first with `pru project add`.
 *
 *  Run from inside a pirouette agent, the new agent is recorded as launched
 *  by that agent, and the dashboard nests it under its launcher.
 */
import { apiPost } from "../api.js";
import { selfAgentRef } from "./handoff.js";

export interface LaunchOptions {
  project?: string;
  model?: string;
  thinking?: string;
}

/** Request body for POST /api/agents. Split out for tests. */
export function buildLaunchBody(
  name: string,
  opts: LaunchOptions,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  const launchedBy = selfAgentRef(env);
  return {
    name,
    projectName: opts.project,
    model: opts.model,
    thinkingLevel: opts.thinking,
    ...(launchedBy ? { launchedBy } : {}),
  };
}

export async function launch(name: string, opts: LaunchOptions): Promise<void> {
  try {
    const agent = await apiPost("/api/agents", buildLaunchBody(name, opts));
    const a = agent as Record<string, unknown>;
    console.log(`✓ agent created: ${a.name} (${a.id})`);
    console.log(`  project: ${a.projectName}`);
    if (a.branchName) console.log(`  branch:  ${a.branchName}`);
    console.log(`  workdir: ${a.worktreePath}`);
    console.log(`  state:   ${a.state}`);
  } catch (err) {
    console.error(`✗ failed to create agent: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}
