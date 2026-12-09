/**
 * Tests for `AgentManager.removeQueuedMessage` — the × on a dashboard queue
 * chip. Pi has no public "remove one queued message" API, so the manager
 * edits pi's internal queues; these tests run against a real AgentSession
 * so a pi upgrade that renames those internals fails here, not in the UI.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createAgentSession,
  SessionManager,
  SettingsManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";

import { AgentManager, QueuedMessageGoneError } from "../agent-manager.js";
import { ProjectManager } from "../project-manager.js";
import { StateManager } from "../state.js";
import type { AgentConfig } from "../types.js";

const dirs: string[] = [];
const sessions: AgentSession[] = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) s.dispose();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

interface Internals {
  _queueSteer(text: string, images?: unknown[]): Promise<void>;
  _queueFollowUp(text: string, images?: unknown[]): Promise<void>;
  agent: {
    steeringQueue: { messages: Array<{ content: string | Array<{ type: string; text?: string }> }> };
    followUpQueue: { messages: unknown[] };
    steer(message: unknown): void;
  };
}

async function setup() {
  const dir = await mkdtemp(path.join(tmpdir(), "pirouette-queue-remove-test-"));
  dirs.push(dir);
  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    sessionManager: SessionManager.inMemory(),
    settingsManager: SettingsManager.inMemory(),
  });
  sessions.push(session);

  const stateManager = new StateManager(dir);
  const manager = new AgentManager(stateManager, new ProjectManager(stateManager, dir), dir);
  const config = {
    id: "a1",
    name: "test",
    projectName: "test",
    worktreePath: dir,
    state: "running",
    createdAt: new Date().toISOString(),
    sessionDir: dir,
  } as unknown as AgentConfig;
  stateManager.putAgent(config);
  (manager as unknown as { handles: Map<string, unknown> }).handles.set("a1", {
    config,
    session,
    unsubscribe: () => {},
  });

  const updates: Array<{ steering: string[]; followUp: string[] }> = [];
  session.subscribe((e) => {
    if (e.type === "queue_update") updates.push({ steering: [...e.steering], followUp: [...e.followUp] });
  });
  return { manager, session, internals: session as unknown as Internals, updates };
}

const queuedTexts = (i: Internals) =>
  i.agent.steeringQueue.messages.map((m) =>
    Array.isArray(m.content) ? m.content.find((b) => b.type === "text")?.text : undefined,
  );

describe("AgentManager.removeQueuedMessage", () => {
  it("drops one steering message from both of pi's queues and emits queue_update", async () => {
    const { manager, session, internals, updates } = await setup();
    await internals._queueSteer("one");
    await internals._queueSteer("two");
    await internals._queueSteer("three");
    await internals._queueFollowUp("later");

    const result = manager.removeQueuedMessage("a1", "steering", 1, "two");

    expect(result).toEqual({ steering: ["one", "three"], followUp: ["later"] });
    expect(session.getSteeringMessages()).toEqual(["one", "three"]);
    expect(queuedTexts(internals)).toEqual(["one", "three"]);
    expect(internals.agent.followUpQueue.messages).toHaveLength(1);
    expect(updates.at(-1)).toEqual({ steering: ["one", "three"], followUp: ["later"] });
  });

  it("removes a follow-up message", async () => {
    const { manager, session, internals } = await setup();
    await internals._queueSteer("now");
    await internals._queueFollowUp("a");
    await internals._queueFollowUp("b");

    manager.removeQueuedMessage("a1", "followUp", 0, "a");

    expect(session.getFollowUpMessages()).toEqual(["b"]);
    expect(internals.agent.followUpQueue.messages).toHaveLength(1);
    expect(session.getSteeringMessages()).toEqual(["now"]);
  });

  it("removes the right one of several identical messages", async () => {
    const { manager, internals } = await setup();
    await internals._queueSteer("same", [{ type: "image", data: "AAAA", mimeType: "image/png" }]);
    await internals._queueSteer("same");

    manager.removeQueuedMessage("a1", "steering", 0, "same");

    // The second (image-less) copy is the one left.
    expect(internals.agent.steeringQueue.messages).toHaveLength(1);
    expect(internals.agent.steeringQueue.messages[0].content).toHaveLength(1);
  });

  it("skips messages an extension queued that the display list doesn't show", async () => {
    const { manager, internals } = await setup();
    await internals._queueSteer("mine");
    internals.agent.steer({ role: "custom", customType: "x", content: "ext", display: false, timestamp: 0 });
    await internals._queueSteer("also mine");

    manager.removeQueuedMessage("a1", "steering", 1, "also mine");

    expect(internals.agent.steeringQueue.messages).toHaveLength(2);
    expect(queuedTexts(internals)).toEqual(["mine", undefined]);
  });

  it("refuses when the client's view of the queue is stale", async () => {
    const { manager, session, internals } = await setup();
    await internals._queueSteer("one");

    expect(() => manager.removeQueuedMessage("a1", "steering", 0, "other")).toThrow(QueuedMessageGoneError);
    expect(() => manager.removeQueuedMessage("a1", "steering", 3, "one")).toThrow(QueuedMessageGoneError);
    expect(session.getSteeringMessages()).toEqual(["one"]);
  });

  it("refuses once the agent has taken the message, even before pi drops its chip", async () => {
    const { manager, session, internals } = await setup();
    await internals._queueSteer("one");
    // The agent loop drains its queue at a turn boundary; the display list
    // only catches up when the message's `message_start` arrives.
    internals.agent.steeringQueue.messages.splice(0);

    expect(() => manager.removeQueuedMessage("a1", "steering", 0, "one")).toThrow(QueuedMessageGoneError);
    expect(session.getSteeringMessages()).toEqual(["one"]);
  });
});
