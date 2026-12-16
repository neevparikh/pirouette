/** pru reparent <agent...> [--under <agent> | --top] — change where chats
 *  sit in the dashboard's tree.
 *
 *  The sidebar nests each chat under the agent that launched it. That is
 *  not always who it works for: a captain that starts a second captain and
 *  hands it part of its crew wants those crew agents nested under the new
 *  captain. Display only; messaging, worktrees and sessions are untouched.
 *
 *  From inside an agent, `--under` defaults to that agent ("adopt these").
 */
import { apiPost } from "../api.js";
import { selfAgentRef } from "./handoff.js";

interface ReparentedAgent {
  id: string;
  name: string;
  launchedBy?: string | null;
}

/** The new launcher for every agent: an agent ref, or null for the top
 *  level. Throws on a contradictory or missing target. Split out for tests. */
export function reparentTarget(
  opts: { under?: string; top?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (opts.top && opts.under) throw new Error("pass either --under or --top, not both");
  if (opts.top) return null;
  const under = opts.under && opts.under !== "self" ? opts.under : selfAgentRef(env);
  if (!under) {
    throw new Error(
      "no --under given, and this shell isn't inside a pirouette agent " +
        "(no PI_SESSION_FILE). Pass --under <agent> or --top.",
    );
  }
  return under;
}

export async function reparent(
  agents: string[],
  opts: { under?: string; top?: boolean },
): Promise<void> {
  let target: string | null;
  try {
    target = reparentTarget(opts);
  } catch (err) {
    console.error(`✗ ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
  let failed = false;
  for (const agent of agents) {
    try {
      const updated = await apiPost<ReparentedAgent>(`/api/agents/${agent}/launcher`, {
        launchedBy: target,
      });
      console.log(
        `✓ ${updated.name} (${updated.id}) ` +
          (updated.launchedBy ? `now under ${updated.launchedBy}` : "moved to the top level"),
      );
    } catch (err) {
      console.error(`✗ ${agent}: ${err instanceof Error ? err.message : err}`);
      failed = true;
    }
  }
  if (failed) process.exit(1);
}
