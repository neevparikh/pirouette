import { describe, expect, it } from "vitest";

import { ancestorIds, buildAgentForest, descendants, flattenTree, nestedAgents } from "../agent-tree.js";

const agent = (id, extra = {}) => ({ id, name: id, ...extra });
const names = (rows) => rows.map((r) => `${"  ".repeat(r.depth)}${r.agent.id}`);
const flatten = (agents, expanded = []) =>
  buildAgentForest(agents).flatMap((tree) => flattenTree(tree, new Set(expanded)));

const swarm = [
  agent("captain"),
  agent("crew-b", { launchedBy: "captain" }),
  agent("crew-a", { launchedBy: "captain" }),
  agent("helper", { launchedBy: "crew-a" }),
  agent("loner"),
];

describe("buildAgentForest", () => {
  it("puts an agent under the agent that launched it, siblings by name", () => {
    const forest = buildAgentForest(swarm);
    expect(forest.map((n) => n.agent.id)).toEqual(["captain", "loner"]);
    expect(forest[0].children.map((n) => n.agent.id)).toEqual(["crew-a", "crew-b"]);
    expect(descendants(forest[0]).map((a) => a.id)).toEqual(["crew-a", "helper", "crew-b"]);
  });

  it("puts a fork under the agent it was forked from", () => {
    const forest = buildAgentForest([agent("a"), agent("a-fork", { parentAgentId: "a" })]);
    expect(forest[0].children.map((n) => n.agent.id)).toEqual(["a-fork"]);
  });

  it("prefers the launcher to the handoff predecessor", () => {
    const forest = buildAgentForest([
      agent("captain"),
      agent("crew", { launchedBy: "captain" }),
      agent("crew-2", { launchedBy: "captain", parentAgentId: "crew" }),
    ]);
    expect(forest[0].children.map((n) => n.agent.id)).toEqual(["crew", "crew-2"]);
  });

  it("makes a root of an agent whose parent isn't listed", () => {
    expect(buildAgentForest([agent("orphan", { launchedBy: "gone" })]).map((n) => n.agent.id)).toEqual([
      "orphan",
    ]);
  });

  it("keeps a live agent out from under an archived one", () => {
    const forest = buildAgentForest([
      agent("old", { archived: true }),
      agent("old-2", { parentAgentId: "old" }),
      agent("old-helper", { launchedBy: "old", archived: true }),
    ]);
    expect(forest.map((n) => n.agent.id)).toEqual(["old", "old-2"]);
    expect(forest[0].children.map((n) => n.agent.id)).toEqual(["old-helper"]);
  });

  it("keeps every agent reachable if parents form a cycle", () => {
    const rows = flatten(
      [agent("x", { launchedBy: "y" }), agent("y", { launchedBy: "x" }), agent("self", { launchedBy: "self" })],
      ["x", "y", "self"],
    );
    expect(rows.map((r) => r.agent.id).sort()).toEqual(["self", "x", "y"]);
  });
});

describe("nestedAgents", () => {
  const nested = (agents, id) => nestedAgents(agents, id).map((a) => a.id);

  it("lists everything under an agent, to any depth", () => {
    expect(nested(swarm, "captain")).toEqual(["crew-a", "helper", "crew-b"]);
    expect(nested(swarm, "crew-a")).toEqual(["helper"]);
    expect(nested(swarm, "loner")).toEqual([]);
    expect(nested(swarm, "nobody")).toEqual([]);
  });

  it("leaves out what the list draws at the top level, below an archived agent", () => {
    const agents = swarm.map((a) => (a.id === "crew-a" ? { ...a, archived: true } : a));
    expect(nested(agents, "captain")).toEqual(["crew-b"]);
    expect(nested(agents, "crew-a")).toEqual([]);
  });
});

describe("flattenTree", () => {
  it("shows only top-level agents until a tree is opened", () => {
    const rows = flatten(swarm);
    expect(names(rows)).toEqual(["captain", "loner"]);
    expect(rows[0]).toMatchObject({ hasChildren: true, open: false });
    expect(rows[0].hidden.map((a) => a.id)).toEqual(["crew-a", "helper", "crew-b"]);
    expect(rows[1]).toMatchObject({ hasChildren: false, open: false, hidden: [] });
  });

  it("opens one level at a time", () => {
    const rows = flatten(swarm, ["captain"]);
    expect(names(rows)).toEqual(["captain", "  crew-a", "  crew-b", "loner"]);
    expect(rows[0].hidden).toEqual([]);
    expect(rows.map((r) => r.parent?.id ?? null)).toEqual([null, "captain", "captain", null]);
    expect(rows[1].hidden.map((a) => a.id)).toEqual(["helper"]);
    expect(names(flatten(swarm, ["captain", "crew-a"]))).toEqual([
      "captain",
      "  crew-a",
      "    helper",
      "  crew-b",
      "loner",
    ]);
  });
});

describe("ancestorIds", () => {
  it("lists the agents above one, nearest first", () => {
    expect(ancestorIds(swarm, "helper")).toEqual(["crew-a", "captain"]);
    expect(ancestorIds(swarm, "captain")).toEqual([]);
    expect(ancestorIds(swarm, "nobody")).toEqual([]);
  });

  it("stops on a cycle", () => {
    const loop = [agent("x", { launchedBy: "y" }), agent("y", { launchedBy: "x" })];
    expect(ancestorIds(loop, "x")).toEqual(["y"]);
  });
});
