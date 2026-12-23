/**
 * Moving a chat under a different launcher (`pru reparent`).
 *
 * The sidebar nests chats by `launchedBy`. setLauncher changes only that
 * field, keeps a running agent's cached config in step, and refuses moves
 * that would turn the tree into a loop.
 */
import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { AgentManager } from "../agent-manager.js";
import { ProjectManager } from "../project-manager.js";
import { StateManager } from "../state.js";
import type { AgentConfig } from "../types.js";

async function makeManager() {
  const dir = await mkdtemp(path.join(tmpdir(), "pirouette-launcher-test-"));
  const stateManager = new StateManager(dir);
  const projectManager = new ProjectManager(stateManager, dir);
  const manager = new AgentManager(stateManager, projectManager, dir);
  const put = (id: string, launchedBy: string | null = null) => {
    const config = {
      id,
      name: `agent-${id}`,
      projectName: "proj",
      worktreePath: path.join(dir, `worktrees/${id}`),
      branchName: `agent/${id}`,
      sessionDir: path.join(dir, `sessions/${id}`),
      state: "waiting_input" as const,
      createdAt: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
      launchedBy,
    } as unknown as AgentConfig;
    stateManager.putAgent(config);
    return config;
  };
  return { manager, stateManager, put };
}

describe("AgentManager.setLauncher", () => {
  it("moves an agent under another and back to the top level", async () => {
    const { manager, stateManager, put } = await makeManager();
    put("aaaa0001");
    put("bbbb0002", "aaaa0001");
    put("cccc0003", "aaaa0001");

    expect(manager.setLauncher("cccc0003", "bbbb0002")?.launchedBy).toBe("bbbb0002");
    expect(stateManager.getAgent("cccc0003")?.launchedBy).toBe("bbbb0002");

    expect(manager.setLauncher("cccc0003", null)?.launchedBy).toBeNull();
    expect(stateManager.getAgent("cccc0003")?.launchedBy).toBeNull();
  });

  it("refuses to make an agent its own ancestor", async () => {
    const { manager, stateManager, put } = await makeManager();
    put("aaaa0001");
    put("bbbb0002", "aaaa0001");
    put("cccc0003", "bbbb0002");

    expect(() => manager.setLauncher("aaaa0001", "aaaa0001")).toThrow(/own launcher/);
    expect(() => manager.setLauncher("aaaa0001", "cccc0003")).toThrow(/loop/);
    expect(stateManager.getAgent("aaaa0001")?.launchedBy).toBeNull();
  });

  it("rejects an unknown launcher and returns null for an unknown agent", async () => {
    const { manager, put } = await makeManager();
    put("aaaa0001");
    expect(() => manager.setLauncher("aaaa0001", "ffff9999")).toThrow(/not found/);
    expect(manager.setLauncher("ffff9999", null)).toBeNull();
  });

  it("updates a running agent's cached config", async () => {
    const { manager, put } = await makeManager();
    put("aaaa0001");
    const config = put("bbbb0002");
    const handle = { config, session: {}, unsubscribe: () => {} };
    (manager as unknown as { handles: Map<string, typeof handle> }).handles.set("bbbb0002", handle);

    manager.setLauncher("bbbb0002", "aaaa0001");
    expect(handle.config.launchedBy).toBe("aaaa0001");
  });
});

describe("AgentManager.archiveTree", () => {
  it("archives an agent and everything nested under it, and nothing else", async () => {
    const { manager, stateManager, put } = await makeManager();
    put("root");
    put("crew", "root");
    put("helper", "crew");
    stateManager.putAgent({ ...put("fork"), parentAgentId: "helper" });
    put("sibling");

    expect(manager.archiveTree("root").map((a) => [a.id, a.archived])).toEqual([
      ["root", true], ["crew", true], ["helper", true], ["fork", true],
    ]);
    expect(stateManager.getAgents().filter((a) => !a.archived).map((a) => a.id)).toEqual(["sibling"]);
    expect(manager.archiveTree("root")).toEqual([]);
  });

  it("leaves live agents under an archived one alone, since they show at the top level", async () => {
    const { manager, stateManager, put } = await makeManager();
    put("root");
    put("crew", "root");
    put("helper", "crew");
    manager.setArchived("crew", true);

    expect(manager.archiveTree("root").map((a) => a.id)).toEqual(["root"]);
    expect(manager.archiveTree("crew")).toEqual([]);
    expect(stateManager.getAgent("helper")?.archived).toBeFalsy();
  });

  it("terminates on a loop", async () => {
    const { manager, put } = await makeManager();
    put("x", "y");
    put("y", "x");
    expect(manager.archiveTree("x").map((a) => a.id)).toEqual(["x", "y"]);
  });
});
