// The sidebar's forest of agents: an agent sits under the agent that
// launched it (or that it was forked from). Pure, so it can be tested
// without the dashboard.

/** The agent `agent` is drawn under, or null for a top-level one. */
export function treeParentId(agent) {
  return agent.launchedBy ?? agent.parentAgentId ?? null;
}

/** Arrange `agents` (the ones the sidebar is showing) into trees. A node is
 *  `{ agent, children }`; siblings are sorted by name. An agent whose parent
 *  isn't in `agents` (archived and hidden, or deleted) is a root, and so is
 *  a live agent whose parent is archived. */
export function buildAgentForest(agents) {
  const nodes = new Map(agents.map((a) => [a.id, { agent: a, children: [] }]));
  const roots = [];
  for (const node of nodes.values()) {
    const parent = nodes.get(treeParentId(node.agent));
    // A live chat is never tucked under an archived one, where showing
    // archived chats would hide it inside a closed tree.
    const tuckedAway = parent?.agent.archived && !node.agent.archived;
    if (parent && parent !== node && !tuckedAway) parent.children.push(node);
    else roots.push(node);
  }
  // Parents are only ever set to an agent that already exists, so a cycle
  // shouldn't happen. If one does, its agents hang off no root: promote one
  // per cycle so every chat stays reachable.
  const seen = new Set();
  const mark = (node) => {
    seen.add(node);
    node.children = node.children.filter((child) => !seen.has(child));
    node.children.forEach(mark);
  };
  roots.forEach(mark);
  for (const node of nodes.values()) {
    if (seen.has(node)) continue;
    roots.push(node);
    mark(node);
  }
  const sort = (list) => {
    list.sort((x, y) => x.agent.name.localeCompare(y.agent.name));
    for (const node of list) sort(node.children);
  };
  sort(roots);
  return roots;
}

/** Every agent below `node`, depth first. */
export function descendants(node) {
  return node.children.flatMap((child) => [child.agent, ...descendants(child)]);
}

/** The unarchived agents nested under agent `id` in the chat list, depth
 *  first: the ones archiving it archives too. An archived agent has none,
 *  since the list never nests a live agent under it. The server's
 *  AgentManager.archiveTree picks the same ones. */
export function nestedAgents(agents, id) {
  const find = (nodes) => {
    for (const node of nodes) {
      const hit = node.agent.id === id ? node : find(node.children);
      if (hit) return hit;
    }
    return null;
  };
  const node = find(buildAgentForest(agents.filter((a) => !a.archived)));
  return node ? descendants(node) : [];
}

/** The rows to draw for one tree, top to bottom. Children of a node whose id
 *  isn't in `expanded` are left out; that node's row carries them in
 *  `hidden` instead, so it can summarize what it is hiding. `parent` is the
 *  agent a row sits under, or null for the tree's root. */
export function flattenTree(root, expanded) {
  const rows = [];
  const walk = (node, depth, parent = null) => {
    const hasChildren = node.children.length > 0;
    const open = hasChildren && expanded.has(node.agent.id);
    rows.push({
      agent: node.agent,
      depth,
      parent,
      hasChildren,
      open,
      hidden: hasChildren && !open ? descendants(node) : [],
    });
    if (open) for (const child of node.children) walk(child, depth + 1, node.agent);
  };
  walk(root, 0);
  return rows;
}

/** Ids of the agents above `id`, nearest first. */
export function ancestorIds(agents, id) {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const out = [];
  let current = byId.get(id);
  while (current) {
    const parent = byId.get(treeParentId(current));
    if (!parent || parent.id === id || out.includes(parent.id)) break;
    out.push(parent.id);
    current = parent;
  }
  return out;
}
