import { describe, it, expect } from "vitest";
import {
  addPendingMessage,
  dropPendingMessages,
  initialTranscriptState,
  pendingAfterHistory,
  messageKey,
  reduceEvent,
  reduceEvents,
  renderMessage,
  renderTranscript,
  renderTranscriptBlocks,
  OLDER_KEY,
  STREAMING_TEXT_KEY,
  STREAMING_THINKING_KEY,
} from "../transcript.js";

// --- reducer tests ---

describe("pendingAfterHistory", () => {
  const pend = (...texts) =>
    texts.reduce((s, t, i) => addPendingMessage(s, { content: t, ts: i }), initialTranscriptState()).pending;
  const user = (content, extra = {}) => ({ role: "user", content, ts: 0, ...extra });

  it("drops pending messages the refetched history already has", () => {
    const prev = [user("continue")];
    const next = [user("continue"), user("continue"), user("later")];
    const out = pendingAfterHistory(pend("continue", "continue", "later", "new"), prev, next, false);
    expect(out.map((m) => m.content)).toEqual(["continue", "new"]);
  });

  it("doesn't count another agent's message as this tab's", () => {
    const out = pendingAfterHistory(pend("hi"), [], [user("hi", { from: { id: "x", name: "p" } })], false);
    expect(out).toHaveLength(1);
  });

  it("drops everything once the agent is idle with nothing queued", () => {
    expect(pendingAfterHistory(pend("/fast"), [], [], true)).toEqual([]);
  });
});

describe("reduceEvent", () => {
  it("starts fresh from initial state", () => {
    expect(initialTranscriptState()).toEqual({
      messages: [],
      streamingText: "",
      streamingThinking: "",
      queue: { steering: [], followUp: [] },
      pending: [],
      compaction: { active: false, reason: null, lastResult: null },
    });
  });

  it("a watch message doesn't confirm a pending row with the same text", () => {
    const s0 = addPendingMessage(initialTranscriptState(), { content: "same", ts: 0 });
    const watch = { id: "w1", kind: "timer", summary: "Timer finished (1h)." };
    const s1 = reduceEvent(s0, { type: "message_end", role: "user", text: "same", watch }, 5);
    expect(s1.pending).toHaveLength(1);
    expect(s1.messages).toEqual([{ role: "user", content: "same", ts: 5, watch }]);
  });

  it("accumulates text deltas", () => {
    const s0 = initialTranscriptState();
    const s1 = reduceEvent(s0, { type: "message_start", role: "assistant" });
    const s2 = reduceEvent(s1, {
      type: "message_update",
      updateType: "text_delta",
      delta: "Hello ",
    });
    const s3 = reduceEvent(s2, {
      type: "message_update",
      updateType: "text_delta",
      delta: "world",
    });
    expect(s3.streamingText).toBe("Hello world");
    expect(s3.messages).toHaveLength(0);
  });

  it("accumulates thinking deltas separately from text", () => {
    const s0 = initialTranscriptState();
    const s1 = reduceEvents(
      [
        { type: "message_start", role: "assistant" },
        { type: "message_update", updateType: "thinking_delta", delta: "hmm " },
        { type: "message_update", updateType: "thinking_delta", delta: "ok" },
        { type: "message_update", updateType: "text_delta", delta: "Done." },
      ],
      s0,
    );
    expect(s1.streamingThinking).toBe("hmm ok");
    expect(s1.streamingText).toBe("Done.");
  });

  it("finalizes thinking + text on message_end in correct order", () => {
    const final = reduceEvents(
      [
        { type: "message_start", role: "assistant" },
        { type: "message_update", updateType: "thinking_delta", delta: "plan: X" },
        { type: "message_update", updateType: "text_delta", delta: "Answer." },
        { type: "message_end", role: "assistant" },
      ],
      initialTranscriptState(),
      1234,
    );
    expect(final.streamingText).toBe("");
    expect(final.streamingThinking).toBe("");
    expect(final.messages).toEqual([
      { role: "thinking", content: "plan: X", ts: 1234 },
      { role: "assistant", content: "Answer.", ts: 1234 },
    ]);
  });

  it("doesn't add empty thinking/text messages", () => {
    const final = reduceEvents(
      [
        { type: "message_start", role: "assistant" },
        { type: "message_update", updateType: "text_delta", delta: "hi" },
        { type: "message_end", role: "assistant" },
      ],
      initialTranscriptState(),
      1,
    );
    expect(final.messages).toEqual([{ role: "assistant", content: "hi", ts: 1 }]);
  });

  it("handles tool_execution_start then _end", () => {
    const final = reduceEvents(
      [
        {
          type: "tool_execution_start",
          toolName: "bash",
          toolCallId: "c1",
          args: { command: "ls" },
        },
        {
          type: "tool_execution_end",
          toolName: "bash",
          toolCallId: "c1",
          isError: false,
          result: { content: [{ type: "text", text: "foo\nbar" }] },
        },
      ],
      initialTranscriptState(),
      5,
    );
    expect(final.messages).toHaveLength(2);
    expect(final.messages[0]).toMatchObject({
      role: "tool",
      toolName: "bash",
      toolCallId: "c1",
      args: { command: "ls" },
    });
    expect(final.messages[1]).toMatchObject({
      role: "tool_result",
      toolName: "bash",
      toolCallId: "c1",
      content: "foo\nbar",
      isError: false,
    });
  });

  it("retains long tool output for expansion", () => {
    const huge = "x".repeat(3000);
    const s = reduceEvent(initialTranscriptState(), {
      type: "tool_execution_end",
      toolName: "bash",
      toolCallId: "c",
      isError: false,
      result: { content: [{ type: "text", text: huge }] },
    });
    expect(s.messages[0].content).toBe(huge);
  });

  it("marks errors on tool_execution_end", () => {
    const s = reduceEvent(initialTranscriptState(), {
      type: "tool_execution_end",
      toolName: "bash",
      toolCallId: "c",
      isError: true,
      result: { content: [{ type: "text", text: "oops" }] },
    });
    expect(s.messages[0].isError).toBe(true);
  });

  it("appends user messages streamed from the server", () => {
    // A message sent by anyone but this browser tab (`pru send`, another
    // agent, a second tab) only ever reaches the UI as an event.
    const s = reduceEvent(
      initialTranscriptState(),
      { type: "message_end", role: "user", text: "start on the refactor" },
      7,
    );
    expect(s.messages).toEqual([
      { role: "user", content: "start on the refactor", ts: 7 },
    ]);
  });

  it("carries image attachments on streamed user messages", () => {
    const images = [{ dataUrl: "data:image/png;base64,AAA", mimeType: "image/png" }];
    const s = reduceEvent(
      initialTranscriptState(),
      { type: "message_end", role: "user", text: "look", images },
      7,
    );
    expect(s.messages[0]).toEqual({ role: "user", content: "look", ts: 7, images });
  });

  it("ignores an empty user message rather than drawing a blank row", () => {
    const s0 = initialTranscriptState();
    const s1 = reduceEvent(s0, { type: "message_end", role: "user", text: "" }, 7);
    expect(s1.messages).toEqual([]);
  });

  it("confirms an optimistic pending message instead of duplicating it", () => {
    const s0 = addPendingMessage(initialTranscriptState(), { content: "hi", ts: 1 });
    const s1 = reduceEvent(s0, { type: "message_end", role: "user", text: "hi" }, 7);
    expect(s1.messages).toEqual([{ role: "user", content: "hi", ts: 7 }]);
    expect(s1.pending).toEqual([]);
  });

  it("places a message sent mid-turn where the agent took it, not where it was typed", () => {
    let s = reduceEvents([
      { type: "message_end", role: "user", text: "go" },
      { type: "tool_execution_start", toolName: "bash", toolCallId: "c1", args: {} },
    ]);
    s = addPendingMessage(s, { content: "also do Y", ts: 1 });
    s = reduceEvents(
      [
        { type: "tool_execution_end", toolName: "bash", toolCallId: "c1", result: { content: [] } },
        { type: "message_start", role: "assistant" },
        { type: "message_update", updateType: "text_delta", delta: "done with X" },
        { type: "message_end", role: "assistant" },
        { type: "message_end", role: "user", text: "also do Y" },
      ],
      s,
    );
    expect(s.messages.map((m) => [m.role, m.content])).toEqual([
      ["user", "go"],
      ["tool", ""],
      ["tool_result", ""],
      ["assistant", "done with X"],
      ["user", "also do Y"],
    ]);
    expect(s.pending).toEqual([]);
  });

  it("keeps the images this tab attached when the echo has none", () => {
    const images = [{ dataUrl: "data:image/png;base64,AA==", mimeType: "image/png" }];
    const s0 = addPendingMessage(initialTranscriptState(), { content: "look", ts: 1, images });
    const s1 = reduceEvent(s0, { type: "message_end", role: "user", text: "look" }, 7);
    expect(s1.messages).toEqual([{ role: "user", content: "look", ts: 7, images }]);
  });

  it("keeps the sender on a message from another agent", () => {
    const from = { id: "a1b2c3d4", name: "parent" };
    const s1 = reduceEvent(initialTranscriptState(), { type: "message_end", role: "user", text: "do X", from }, 7);
    expect(s1.messages).toEqual([{ role: "user", content: "do X", ts: 7, from }]);
  });

  it("does not let an agent's message confirm the user's pending one", () => {
    const s0 = addPendingMessage(initialTranscriptState(), { content: "hi", ts: 1 });
    const from = { id: "a1b2c3d4", name: "parent" };
    const s1 = reduceEvent(s0, { type: "message_end", role: "user", text: "hi", from }, 7);
    expect(s1.messages).toEqual([{ role: "user", content: "hi", ts: 7, from }]);
    expect(s1.pending).toHaveLength(1);
  });

  it("confirms one pending message per echo when the same text is sent twice", () => {
    let s0 = addPendingMessage(initialTranscriptState(), { content: "continue", ts: 1 });
    s0 = addPendingMessage(s0, { content: "continue", ts: 2 });
    const s1 = reduceEvent(s0, { type: "message_end", role: "user", text: "continue" }, 7);
    expect(s1.messages).toHaveLength(1);
    expect(s1.pending).toHaveLength(1);
    const s2 = reduceEvent(s1, { type: "message_end", role: "user", text: "continue" }, 8);
    expect(s2.messages).toHaveLength(2);
    expect(s2.pending).toEqual([]);
  });

  it("appends a streamed user message that doesn't match any pending one", () => {
    const s0 = addPendingMessage(initialTranscriptState(), { content: "mine", ts: 1 });
    const s1 = reduceEvent(s0, { type: "message_end", role: "user", text: "theirs" }, 7);
    expect(s1.messages).toEqual([{ role: "user", content: "theirs", ts: 7 }]);
    expect(s1.pending.map((m) => m.content)).toEqual(["mine"]);
  });

  it("drops one pending message per text handed back", () => {
    let s = addPendingMessage(initialTranscriptState(), { content: "a", ts: 1 });
    s = addPendingMessage(s, { content: "b", ts: 2 });
    s = addPendingMessage(s, { content: "a", ts: 3 });
    expect(dropPendingMessages(s, ["a", "zzz"]).pending.map((m) => m.ts)).toEqual([2, 3]);
  });

  it("keeps in-flight assistant streaming intact around a user message", () => {
    // A steering message is consumed mid-turn: the partial assistant text
    // must survive so the live bubble doesn't blank out.
    const s0 = reduceEvents(
      [
        { type: "message_start", role: "assistant" },
        { type: "message_update", updateType: "text_delta", delta: "working" },
      ],
      initialTranscriptState(),
    );
    const s1 = reduceEvent(s0, { type: "message_end", role: "user", text: "stop" }, 7);
    expect(s1.streamingText).toBe("working");
    expect(s1.messages).toEqual([{ role: "user", content: "stop", ts: 7 }]);
  });

  it("is pure (doesn't mutate input state)", () => {
    const s0 = initialTranscriptState();
    const frozen = Object.freeze({ ...s0, messages: Object.freeze([...s0.messages]) });
    reduceEvent(frozen, { type: "message_start", role: "assistant" });
    // If it tried to mutate, the freeze would throw. Reaching here = ok.
    expect(frozen.messages).toHaveLength(0);
  });

  it("queue_update populates state.queue (mirroring pi's session queues)", () => {
    const s0 = initialTranscriptState();
    const s1 = reduceEvent(s0, {
      type: "queue_update",
      steering: ["wait, do X first"],
      followUp: ["and also Y", "and Z"],
    });
    expect(s1.queue).toEqual({
      steering: ["wait, do X first"],
      followUp: ["and also Y", "and Z"],
    });
    // Other state is untouched.
    expect(s1.messages).toEqual([]);
    expect(s1.streamingText).toBe("");
  });

  it("queue persists through unrelated events", () => {
    let s = reduceEvent(initialTranscriptState(), {
      type: "queue_update",
      steering: ["hold on"],
      followUp: [],
    });
    s = reduceEvent(s, { type: "message_start", role: "assistant" });
    s = reduceEvent(s, { type: "message_update", updateType: "text_delta", delta: "hi" });
    s = reduceEvent(s, { type: "message_end", role: "assistant" });
    expect(s.queue.steering).toEqual(["hold on"]);
  });

  it("compaction_start flips compaction.active and carries reason", () => {
    const s = reduceEvent(initialTranscriptState(), {
      type: "compaction_start",
      reason: "manual",
    });
    expect(s.compaction.active).toBe(true);
    expect(s.compaction.reason).toBe("manual");
    expect(s.compaction.lastResult).toBeNull();
  });

  it("compaction_end clears active and stores lastResult", () => {
    let s = reduceEvent(initialTranscriptState(), {
      type: "compaction_start",
      reason: "auto",
    });
    s = reduceEvent(s, {
      type: "compaction_end",
      reason: "auto",
      aborted: false,
      willRetry: false,
    });
    expect(s.compaction.active).toBe(false);
    expect(s.compaction.reason).toBeNull();
    expect(s.compaction.lastResult).toMatchObject({
      reason: "auto",
      aborted: false,
      willRetry: false,
    });
  });

  it("compaction events do not disturb other transcript state", () => {
    let s = reduceEvent(initialTranscriptState(), { type: "message_start", role: "assistant" });
    s = reduceEvent(s, { type: "message_update", updateType: "text_delta", delta: "hello" });
    s = reduceEvent(s, { type: "compaction_start", reason: "manual" });
    expect(s.streamingText).toBe("hello");
    expect(s.compaction.active).toBe(true);
    s = reduceEvent(s, { type: "compaction_end", reason: "manual", aborted: false, willRetry: false });
    expect(s.streamingText).toBe("hello");
    expect(s.compaction.active).toBe(false);
  });
});

describe("compaction outcomes", () => {
  function finish(event) {
    return reduceEvent(initialTranscriptState(), {
      type: "compaction_end", reason: "threshold", aborted: false, willRetry: false, ...event,
    }, 1234);
  }

  it.each(["manual", "threshold", "overflow"])("shows %s errors, not success", (reason) => {
    const errorMessage = "Summarization failed: generation hit the token cap and the summary is incomplete";
    const state = finish({ reason, errorMessage });
    expect(state.compaction.lastResult).toMatchObject({ errorMessage, result: null });
    const html = renderTranscript(state, new Set());
    expect(html).toContain('role="alert"');
    expect(html).toContain("compaction failed");
    expect(html).toContain(errorMessage);
    expect(html).not.toContain("context compacted");
    expect(html).not.toContain("text-base16-green");
  });

  it("escapes provider error text instead of treating it as HTML or Markdown", () => {
    const html = renderTranscript(finish({ errorMessage: '<img src=x onerror="alert(1)"> **error** & failure' }), new Set());
    expect(html).toContain("&lt;img");
    expect(html).toContain("&amp; failure");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<strong>");
  });

  it.each(["threshold", "overflow"])("suggests /compact or /handoff after an automatic (%s) failure", (reason) => {
    const html = renderTranscript(finish({ reason, errorMessage: "Summarization failed" }), new Set());
    expect(html).toContain("may need a manual /compact or /handoff");
  });

  it("doesn't suggest /compact after a requested compaction failed", () => {
    const html = renderTranscript(finish({ reason: "manual", errorMessage: "Summarization failed" }), new Set());
    expect(html).toContain("compaction failed (requested)");
    expect(html).not.toContain("/handoff");
  });

  it.each([
    ["Compaction failed: Nothing to compact (session too small)", "nothing to compact yet"],
    ["Compaction failed: Already compacted", "already compacted"],
  ])("shows %j as a skipped compaction, not a failure", (errorMessage, note) => {
    const html = renderTranscript(finish({ reason: "manual", errorMessage }), new Set());
    expect(html).toContain(`compaction skipped (requested): ${note}`);
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain("compaction failed");
    expect(html).not.toContain("text-base16-red");
    expect(html).not.toContain("/handoff");
    expect(html).not.toContain("context compacted");
  });

  it("requires a result before claiming success", () => {
    const html = renderTranscript(finish({}), new Set());
    expect(html).toContain("compaction ended without a result");
    expect(html).not.toContain("context compacted");
  });

  it("shows success with before/after accounting", () => {
    const result = { tokensBefore: 120000, estimatedTokensAfter: 23000 };
    const state = finish({ result });
    expect(state.compaction.lastResult.result).toEqual(result);
    const html = renderTranscript(state, new Set());
    expect(html).toContain("context compacted (automatic threshold)");
    expect(html).toContain("120,000 → ~23,000 tokens");
    expect(html).not.toContain("compaction failed");
  });

  it("doesn't render invalid token accounting", () => {
    const html = renderTranscript(finish({ result: { tokensBefore: -1, estimatedTokensAfter: NaN } }), new Set());
    expect(html).toContain("context compacted");
    expect(html).not.toContain("NaN");
    expect(html).not.toContain("tokens");
  });

  it("shows cancellation separately from failure or success", () => {
    const html = renderTranscript(finish({ aborted: true, reason: "manual" }), new Set());
    expect(html).toContain("compaction aborted (requested)");
    expect(html).not.toContain("context compacted");
    expect(html).not.toContain("compaction failed");
  });

  it("prioritizes an error over result metadata", () => {
    const html = renderTranscript(finish({ errorMessage: "failure", result: { tokensBefore: 1 } }), new Set());
    expect(html).toContain("compaction failed");
    expect(html).not.toContain("context compacted");
  });

  it.each([
    { type: "message_start", role: "assistant" },
    { type: "message_update", updateType: "text_delta", delta: "working" },
    { type: "message_end", role: "assistant" },
    { type: "tool_execution_start", toolName: "read", toolCallId: "one", args: {} },
    { type: "tool_execution_end", toolName: "read", toolCallId: "one", result: { content: [] } },
    { type: "queue_update", steering: [], followUp: [] },
    { type: "agent_end" },
  ])("keeps failure status through $type", (event) => {
    const state = reduceEvent(finish({ errorMessage: "summary failed" }), event);
    expect(renderTranscript(state, new Set())).toContain("summary failed");
  });

  it("keeps an error through unrelated events and replaces it after successful recovery", () => {
    let state = finish({ errorMessage: "summary failed" });
    state = reduceEvent(state, { type: "agent_end" });
    expect(renderTranscript(state, new Set())).toContain("summary failed");
    state = reduceEvent(state, { type: "compaction_start", reason: "overflow" });
    expect(renderTranscript(state, new Set())).toContain("compacting context… (context recovery)");
    state = reduceEvent(state, {
      type: "compaction_end", reason: "overflow", aborted: false, willRetry: true,
      result: { tokensBefore: 120000, estimatedTokensAfter: 23000 },
    });
    const html = renderTranscript(state, new Set());
    expect(html).toContain("context compacted (context recovery)");
    expect(html).not.toContain("summary failed");
  });
});

// --- full mock transcript ---

/** A realistic transcript: user message → assistant thinks → uses bash → replies. */
const BASH_TRANSCRIPT_EVENTS = [
  { type: "agent_start" },
  { type: "turn_start" },
  { type: "message_start", role: "assistant" },
  { type: "message_update", updateType: "thinking_delta", delta: "Need to list files..." },
  {
    type: "message_update",
    updateType: "toolcall_end",
    toolName: "bash",
    toolCallId: "call_1",
  },
  { type: "message_end", role: "assistant" },
  {
    type: "tool_execution_start",
    toolName: "bash",
    toolCallId: "call_1",
    args: { command: "ls -la", description: "list files" },
  },
  {
    type: "tool_execution_end",
    toolName: "bash",
    toolCallId: "call_1",
    isError: false,
    result: { content: [{ type: "text", text: "total 8\nfile.txt" }] },
  },
  { type: "turn_end" },
  { type: "turn_start" },
  { type: "message_start", role: "assistant" },
  { type: "message_update", updateType: "text_delta", delta: "Found " },
  { type: "message_update", updateType: "text_delta", delta: "**1 file**." },
  { type: "message_end", role: "assistant" },
  { type: "turn_end" },
  { type: "agent_end" },
];

describe("mock transcript", () => {
  it("produces the expected timeline", () => {
    const state = reduceEvents(BASH_TRANSCRIPT_EVENTS, initialTranscriptState(), 100);

    // Order: thinking → tool → tool_result → assistant
    expect(state.messages.map((m) => m.role)).toEqual([
      "thinking",
      "tool",
      "tool_result",
      "assistant",
    ]);
    expect(state.streamingText).toBe("");
    expect(state.streamingThinking).toBe("");
  });

  it("renders the timeline without throwing", () => {
    const state = reduceEvents(BASH_TRANSCRIPT_EVENTS, initialTranscriptState(), 100);
    const html = renderTranscript(state);
    expect(html).toContain("thinking");
    expect(html).toContain("bash");
    expect(html).toContain("list files");
    // Assistant markdown renders bold
    expect(html).toMatch(/<strong>1 file<\/strong>/);
  });
});

// --- renderMessage HTML snapshots (shape-only) ---

describe("renderMessage", () => {
  it("user message with image attachments renders an inline <img>", () => {
    const html = renderMessage(
      {
        role: "user",
        content: "look",
        ts: 0,
        images: [{ dataUrl: "data:image/png;base64,iVBOR", mimeType: "image/png" }],
      },
      0,
    );
    expect(html).toContain("<img");
    expect(html).toContain('src="data:image/png;base64,iVBOR"');
    // Text bubble still renders alongside.
    expect(html).toContain("look");
  });

  it("renders history images by their server URL, and drops other URLs", () => {
    const url = "/api/agents/abc/images/0123456789abcdef0123456789abcdef";
    const html = renderMessage(
      {
        role: "tool_result",
        content: "",
        toolName: "screenshot",
        toolCallId: "t1",
        ts: 0,
        images: [{ url, mimeType: "image/png" }, { url: "https://example.com/x.png", mimeType: "image/png" }],
      },
      0,
    );
    expect(html).toContain(`src="${url}"`);
    expect(html).not.toContain("example.com");
  });

  it("user message with image but no text renders only the image", () => {
    const html = renderMessage(
      {
        role: "user",
        content: "",
        ts: 0,
        images: [{ dataUrl: "data:image/png;base64,iVBOR", mimeType: "image/png" }],
      },
      0,
    );
    expect(html).toContain("<img");
    // No text bubble div.
    expect(html).not.toContain("bg-base16-blue/15");
  });

  it("todo tool_result drops the boilerplate body but keeps the progress", () => {
    const html = renderMessage(
      {
        role: "tool_result",
        toolName: "manage_todo_list",
        content:
          "Todos have been modified successfully. 1/3 completed. Ensure that you continue to use the todo list to track your progress.",
        ts: 0,
      },
      0,
    );
    expect(html).toContain("1/3 completed");
    expect(html).not.toContain("Ensure that you continue");
  });

  it("a failed todo tool_result still shows its body", () => {
    const html = renderMessage(
      {
        role: "tool_result",
        toolName: "manage_todo_list",
        content: "Validation failed: id must be a number",
        isError: true,
        ts: 0,
      },
      0,
    );
    expect(html).toContain("Validation failed");
  });

  it("tool_result with images renders them under the expand chevron", () => {
    const html = renderMessage(
      {
        role: "tool_result",
        toolName: "screenshot",
        content: "",
        ts: 0,
        images: [{ dataUrl: "data:image/png;base64,XYZ", mimeType: "image/png" }],
      },
      0,
      new Set(["tool_result-0"]),
    );
    expect(html).toContain("<img");
    expect(html).toContain('src="data:image/png;base64,XYZ"');
  });

  it("a message from another agent is labelled with its sender, not drawn as the user", () => {
    const html = renderMessage(
      { role: "user", content: "run it", ts: 0, from: { id: "a1b2c3d4", name: "<b>parent</b>" } },
      0,
    );
    expect(html).toContain("pi-row-agent-msg");
    expect(html).not.toContain("pi-row-user");
    expect(html).toContain('data-open-agent="a1b2c3d4"');
    expect(html).toContain("&lt;b&gt;parent&lt;/b&gt;");
    expect(html).toContain("run it");
  });

  it("a message from a fired watch is labelled with the watch", () => {
    const html = renderMessage(
      { role: "user", content: "PR #12 was merged.", ts: 0, watch: { id: "w3", kind: "pr", summary: "<i>merged</i>" } },
      0,
    );
    expect(html).toContain("pi-row-watch-msg");
    expect(html).not.toContain("pi-row-user");
    expect(html).toContain("watch w3 fired");
    expect(html).toContain("&lt;i&gt;merged&lt;/i&gt;");
  });

  it("user message renders as a flat pi-cli row with escaped content", () => {
    // v0.12.0: flat layout. User messages are inline rows (no
    // right-aligned bubble), distinguished by a subtle bg tint via
    // the `pi-row-user` class.
    const html = renderMessage(
      { role: "user", content: "<script>x</script>", ts: 0 },
      0,
    );
    expect(html).toContain("pi-row-user");
    expect(html).toContain("&lt;script&gt;");
    // Old right-aligned alignment should no longer appear.
    expect(html).not.toContain("items-end");
    expect(html).not.toContain("justify-end");
  });

  it("assistant message renders markdown in a flat pi-cli row", () => {
    const html = renderMessage(
      { role: "assistant", content: "**bold**", ts: 0 },
      0,
    );
    expect(html).toContain("pi-row-assistant");
    // No widthCols supplied -> falls back to the legacy renderMarkdown
    // path which still emits a <strong> tag inside .md.
    expect(html).toMatch(/<strong>bold<\/strong>/);
    // Old left-aligned bubble classes should not appear.
    expect(html).not.toContain("justify-start");
  });

  it("streaming assistant has the streaming-body id and cursor", () => {
    const html = renderMessage(
      { role: "assistant", content: "partial", ts: 0, streaming: true },
      0,
    );
    expect(html).toContain('id="streaming-body"');
    expect(html).toContain("▊");
  });

  it("streaming assistant renders markdown as it streams when widthCols is set", () => {
    const html = renderMessage(
      { role: "assistant", content: "# Heading\n\nsome **bold** text", ts: 0, streaming: true },
      0,
      undefined,
      { widthCols: 80 },
    );
    // Uses the pi-tui markdown renderer (pi-md), not raw escaped text.
    expect(html).toContain('id="streaming-body"');
    expect(html).toContain('class="pi-md"');
    expect(html).toContain("pi-heading");
    expect(html).toContain("pi-strong");
    // Still carries the blinking cursor.
    expect(html).toContain("▊");
  });

  it("streaming assistant falls back to escaped text without widthCols", () => {
    const html = renderMessage(
      { role: "assistant", content: "<script>x</script>", ts: 0, streaming: true },
      0,
    );
    expect(html).toContain('id="streaming-body"');
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain('class="pi-md"');
  });

  it("tool call uses smart header from describeToolCall", () => {
    const html = renderMessage(
      {
        role: "tool",
        content: "",
        toolName: "bash",
        toolCallId: "c",
        args: { command: "ls", description: "list" },
        ts: 0,
      },
      0,
    );
    expect(html).toContain("list");
    expect(html).toContain("ls");
  });

  it("tool result uses summary label", () => {
    // v0.13.5: success icon (✓/✗) dropped per user request. Tool
    // name still in cyan for success; red for errors. Summary in
    // muted text.
    const html = renderMessage(
      {
        role: "tool_result",
        toolName: "read",
        content: "a\nb\nc",
        isError: false,
        ts: 0,
      },
      0,
    );
    expect(html).not.toContain("✓");
    expect(html).toMatch(/<span[^>]*class="text-base16-cyan[^"]*"[^>]*>read<\/span>/);
    expect(html).toContain("3 lines");
  });

  it("tool result error renders tool name in red instead of cyan", () => {
    const html = renderMessage(
      {
        role: "tool_result",
        toolName: "bash",
        content: "fail",
        isError: true,
        ts: 0,
      },
      0,
    );
    // No icon glyph
    expect(html).not.toContain("✗");
    expect(html).not.toContain("✓");
    // Tool name renders in red (error signal moved from icon to name)
    expect(html).toMatch(/<span[^>]*class="text-base16-red[^"]*"[^>]*>bash<\/span>/);
    expect(html).not.toMatch(/<span[^>]*class="text-base16-cyan[^"]*"[^>]*>bash<\/span>/);
  });

  it("thinking renders collapsed by default", () => {
    const longThinking = "a".repeat(200);
    const html = renderMessage(
      { role: "thinking", content: longThinking, ts: 0 },
      0,
    );
    expect(html).toContain("thinking");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('class="message-preview-body is-collapsed"');
  });

  it("thinking expands when key is in expandedItems", () => {
    const longThinking = "a".repeat(200);
    const msg = { role: "thinking", content: longThinking, ts: 0 };
    const expanded = new Set([messageKey(msg, 0)]);
    const collapsedHtml = renderMessage(msg, 0, new Set());
    const expandedHtml = renderMessage(msg, 0, expanded);
    expect(collapsedHtml).toContain('class="message-preview-body is-collapsed"');
    expect(expandedHtml).not.toContain("is-collapsed");
    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain("Show less");
    expect(collapsedHtml).toContain("Show all");
  });

  it("system message renders in orange warning style", () => {
    const html = renderMessage(
      { role: "system", content: "something broke", ts: 0 },
      0,
    );
    expect(html).toContain("base16-orange");
    expect(html).toContain("something broke");
  });

  it("offers a rollback on a refused turn, and only there", () => {
    const blocked = renderMessage(
      { role: "system", content: "Error: blocked under the Usage Policy", ts: 1234, blocked: true },
      0,
    );
    expect(blocked).toContain('data-rollback-ts="1234"');
    const plain = renderMessage({ role: "system", content: "Error: overloaded", ts: 1234 }, 0);
    expect(plain).not.toContain("data-rollback-ts");
  });

  it("unknown role returns empty string", () => {
    expect(renderMessage({ role: "nonsense", content: "x", ts: 0 }, 0)).toBe("");
  });
});

// --- block reconciliation contract --------------------------------
//
// app.js's reconciler relies on stable `data-msg-key` attributes and the
// per-block split returned by `renderTranscriptBlocks` to avoid rebuilding
// the whole transcript on every event. These tests lock in those contracts.

describe("renderTranscriptBlocks", () => {
  it("emits one block per finalized message with stable keys", () => {
    const state = {
      messages: [
        { role: "user", content: "hi", ts: 1 },
        { role: "assistant", content: "hello", ts: 2 },
        { role: "user", content: "again", ts: 3 },
      ],
      streamingText: "",
      streamingThinking: "",
    };
    const blocks = renderTranscriptBlocks(state);
    expect(blocks.map((b) => b.key)).toEqual(["msg:0", "msg:1", "msg:2"]);
    // Each block's html starts with the wrapper element carrying the same key.
    for (const b of blocks) {
      expect(b.html).toContain(`data-msg-key="${b.key}"`);
    }
  });

  it("draws messages the agent hasn't taken yet below its in-flight reply", () => {
    let state = {
      ...initialTranscriptState(),
      messages: [{ role: "user", content: "go", ts: 1 }],
      streamingText: "working",
    };
    state = addPendingMessage(state, { content: "and then Y", ts: 2 });
    const blocks = renderTranscriptBlocks(state);
    const pendingKey = `pending:${state.pending[0].pendingId}`;
    expect(blocks.map((b) => b.key)).toEqual(["msg:0", STREAMING_TEXT_KEY, pendingKey]);
    expect(blocks[2].html).toContain(`data-msg-key="${pendingKey}"`);
    expect(blocks[2].html).toContain("and then Y");
  });

  it("emits each tool/tool_result as its own row (no grouping widget)", () => {
    // v0.12.6: pi-cli does not group consecutive tool calls. We
    // dropped the `run:<i>:<j>` collapsible-widget block and now
    // always emit per-message rows, whether the run is completed
    // (followed by an assistant message) or still in flight.
    const state = {
      messages: [
        { role: "tool", toolName: "read", args: {}, toolCallId: "c1", ts: 1 },
        { role: "tool_result", toolName: "read", content: "ok", toolCallId: "c1", ts: 2 },
        { role: "assistant", content: "done", ts: 3 },
      ],
      streamingText: "",
      streamingThinking: "",
    };
    const blocks = renderTranscriptBlocks(state);
    expect(blocks.map((b) => b.key)).toEqual([
      "tc:c1:tool",
      "tc:c1:tool_result",
      "msg:2",
    ]);
  });

  it("emits live tool rows individually when there's no follow-up", () => {
    const state = {
      messages: [
        { role: "tool", toolName: "read", args: {}, toolCallId: "c1", ts: 1 },
        { role: "tool_result", toolName: "read", content: "ok", toolCallId: "c1", ts: 2 },
      ],
      streamingText: "",
      streamingThinking: "",
    };
    const blocks = renderTranscriptBlocks(state);
    expect(blocks.map((b) => b.key)).toEqual([
      "tc:c1:tool",
      "tc:c1:tool_result",
    ]);
  });

  it("adds streaming bubbles with stable sentinel keys", () => {
    const state = {
      messages: [{ role: "user", content: "hi", ts: 1 }],
      streamingText: "reply...",
      streamingThinking: "hmm",
    };
    const blocks = renderTranscriptBlocks(state);
    const keys = blocks.map((b) => b.key);
    // Order: finalized messages, then thinking, then text.
    expect(keys).toEqual(["msg:0", STREAMING_THINKING_KEY, STREAMING_TEXT_KEY]);
  });

  it("is consistent with the string form of renderTranscript", () => {
    const state = {
      messages: [
        { role: "user", content: "a", ts: 1 },
        { role: "assistant", content: "b", ts: 2 },
      ],
      streamingText: "",
      streamingThinking: "",
    };
    const joined = renderTranscriptBlocks(state).map((b) => b.html).join("");
    expect(joined).toBe(renderTranscript(state));
  });
});

describe("renderTranscriptBlocks windowing and caching", () => {
  const chat = (n) => ({
    ...initialTranscriptState(),
    messages: Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `message ${i}`, ts: i })),
  });

  it("renders only from startIndex, behind an earlier-messages row", () => {
    const state = chat(10);
    const blocks = renderTranscriptBlocks(state, new Set(), { startIndex: 7 });
    expect(blocks.map((b) => b.key)).toEqual([OLDER_KEY, "msg:7", "msg:8", "msg:9"]);
    expect(blocks[0].html).toContain("7 earlier messages");
    expect(blocks[0].html).toContain("data-load-older");
    expect(renderTranscriptBlocks(state, new Set(), { startIndex: 0 })).toHaveLength(10);
    // Clamped past the end.
    expect(renderTranscriptBlocks(state, new Set(), { startIndex: 99 }).map((b) => b.key)).toEqual([OLDER_KEY]);
  });

  it("re-renders a message only when something it shows changes", () => {
    let state = reduceEvents([
      { type: "tool_execution_start", toolName: "bash", toolCallId: "c1", args: { command: "pwd" } },
    ]);
    const before = renderTranscriptBlocks(state, new Set(), { widthCols: 80 });
    expect(before[0].html).toContain("tool-status-running");
    // Same inputs: same (cached) html.
    expect(renderTranscriptBlocks(state, new Set(), { widthCols: 80 })[0].html).toBe(before[0].html);
    // The call's row reflects its result.
    state = reduceEvent(state, { type: "tool_execution_end", toolName: "bash", toolCallId: "c1", result: { content: [{ type: "text", text: "/tmp" }] } });
    const after = renderTranscriptBlocks(state, new Set(), { widthCols: 80 });
    expect(after[0].html).toContain("tool-status-completed");
    // Expanding a row, and a width change, re-render it.
    const text = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
    const long = { ...initialTranscriptState(), messages: [{ role: "user", content: text, ts: 1 }] };
    const collapsed = renderTranscriptBlocks(long, new Set(), { widthCols: 80 })[0].html;
    expect(renderTranscriptBlocks(long, new Set(["msg:0"]), { widthCols: 80 })[0].html).not.toBe(collapsed);
    expect(renderTranscriptBlocks(long, new Set(), { widthCols: 40 })[0].html).not.toBe(collapsed);
    expect(renderTranscriptBlocks(long, new Set(), { widthCols: 80 })[0].html).toBe(collapsed);
  });
});

describe("renderTranscriptBlocks view filter", () => {
  const tool = (id) => [
    { role: "tool", toolName: "bash", toolCallId: id, args: { command: "ls" }, content: "", ts: 0 },
    { role: "tool_result", toolName: "bash", toolCallId: id, content: "ok", ts: 0 },
  ];
  // Two turns: idx 0-7 and 8-9.
  const state = {
    ...initialTranscriptState(),
    messages: [
      { role: "user", content: "do it", ts: 0 },
      { role: "thinking", content: "hmm", ts: 0 },
      { role: "assistant", content: "Looking.", ts: 0 },
      ...tool("c1"),
      ...tool("c2"),
      { role: "assistant", content: "Done.", ts: 0 },
      { role: "user", content: "thanks", ts: 0 },
      { role: "assistant", content: "Welcome.", ts: 0 },
    ],
  };
  const OUTPUTS = { thinking: false, tools: false, interim: false };
  const keys = (view, expanded = new Set(), opts = {}) =>
    renderTranscriptBlocks(state, expanded, { view, ...opts }).map((b) => b.key);

  it("shows everything without a view, or with nothing hidden", () => {
    expect(keys(undefined)).toHaveLength(10);
    expect(keys({ thinking: true, tools: true, interim: true })).toEqual(keys(undefined));
  });

  it("folds a turn's actions into one row, keeping its final message", () => {
    const blocks = renderTranscriptBlocks(state, new Set(), { view: OUTPUTS });
    expect(blocks.map((b) => b.key)).toEqual(["msg:0", "fold:msg:1", "msg:7", "msg:8", "msg:9"]);
    expect(blocks[1].html).toContain("2 tool calls · 1 thinking block · 1 interim message hidden");
    expect(blocks[1].html).toContain('data-toggle="fold:msg:1"');
    expect(blocks[1].html).toContain('aria-expanded="false"');
  });

  it("hides each kind independently", () => {
    expect(keys({ thinking: false })).toEqual([
      "msg:0", "fold:msg:1", "msg:2", "tc:c1:tool", "tc:c1:tool_result", "tc:c2:tool", "tc:c2:tool_result", "msg:7", "msg:8", "msg:9",
    ]);
    expect(keys({ tools: false })).toEqual(["msg:0", "msg:1", "msg:2", "fold:tc:c1:tool", "msg:7", "msg:8", "msg:9"]);
    expect(keys({ interim: false })).toEqual([
      "msg:0", "msg:1", "fold:msg:2", "tc:c1:tool", "tc:c1:tool_result", "tc:c2:tool", "tc:c2:tool_result", "msg:7", "msg:8", "msg:9",
    ]);
  });

  it("opens a fold in place when its key is expanded", () => {
    const blocks = renderTranscriptBlocks(state, new Set(["fold:msg:1"]), { view: OUTPUTS });
    expect(blocks.map((b) => b.key)).toEqual([
      "msg:0", "fold:msg:1", "msg:1", "msg:2", "tc:c1:tool", "tc:c1:tool_result", "tc:c2:tool", "tc:c2:tool_result", "msg:7", "msg:8", "msg:9",
    ]);
    expect(blocks[1].html).toContain('aria-expanded="true"');
    expect(blocks[1].html).not.toContain(" hidden<");
  });

  it("keeps a fold's key and counts when the window starts inside it", () => {
    const blocks = renderTranscriptBlocks(state, new Set(), { view: OUTPUTS, startIndex: 4 });
    expect(blocks.map((b) => b.key)).toEqual([OLDER_KEY, "fold:msg:1", "msg:7", "msg:8", "msg:9"]);
    expect(blocks[1].html).toContain("2 tool calls");
    expect(keys(OUTPUTS, new Set(["fold:msg:1"]), { startIndex: 4 }).slice(0, 4)).toEqual([
      OLDER_KEY, "fold:msg:1", "tc:c1:tool_result", "tc:c2:tool",
    ]);
  });

  it("treats text still streaming as the turn's final message", () => {
    const live = {
      ...state,
      messages: [...state.messages, ...tool("c3")],
      streamingText: "More",
      streamingThinking: "pondering",
    };
    const blocks = renderTranscriptBlocks(live, new Set(), { view: OUTPUTS });
    expect(blocks.map((b) => b.key)).toEqual(["msg:0", "fold:msg:1", "msg:7", "msg:8", "fold:msg:9", STREAMING_TEXT_KEY]);
    expect(blocks[4].html).toContain("1 tool call · 1 interim message hidden");
    // Thinking alone can stay visible.
    expect(renderTranscriptBlocks(live, new Set(), { view: { tools: false } }).map((b) => b.key))
      .toContain(STREAMING_THINKING_KEY);
  });

  it("names the tool still running behind a fold", () => {
    const running = reduceEvents([
      { type: "tool_execution_start", toolName: "bash", toolCallId: "r1", args: { command: "sleep 9" } },
    ]);
    const html = (agentRunning) =>
      renderTranscriptBlocks(running, new Set(), { view: OUTPUTS, agentRunning })[0].html;
    expect(html(true)).toContain("fold-running");
    expect(html(false)).not.toContain("fold-running");
  });
});

describe("messages to other agents", () => {
  const call = (id, command) => ({ role: "tool", toolName: "bash", toolCallId: id, args: { command }, content: "", ts: 0 });
  const result = (id, content, isError = false) => ({ role: "tool_result", toolName: "bash", toolCallId: id, content, isError, ts: 0 });
  const agents = [{ id: "a1b2c3d4", name: "builder" }];
  const state = {
    ...initialTranscriptState(),
    messages: [
      { role: "user", content: "go", ts: 0 },
      call("c1", "ls"),
      result("c1", "x"),
      call("s1", 'pru send a1b2c3d4 "Please **build** it." 2>&1 | tail -1'),
      result("s1", "✓ message sent to a1b2c3d4 as agent me"),
      call("c2", "ls"),
      result("c2", "y"),
      { role: "assistant", content: "Asked the builder.", ts: 0 },
    ],
  };
  const OUTPUTS = { thinking: false, tools: false, interim: false };

  it("draws the send as a message and folds its output into the row", () => {
    const blocks = renderTranscriptBlocks(state, new Set(), { agents });
    expect(blocks.map((b) => b.key)).toEqual([
      "msg:0", "tc:c1:tool", "tc:c1:tool_result", "tc:s1:tool", "tc:c2:tool", "tc:c2:tool_result", "msg:7",
    ]);
    const row = blocks[3].html;
    expect(row).toContain("pi-row-agent-send");
    expect(row).toContain('data-open-agent="a1b2c3d4"');
    expect(row).toContain(">builder</button>");
    expect(row).toContain("Please **build** it.");
    expect(row).toContain("Sent");
    expect(row).not.toContain("tail -1");
    expect(renderTranscriptBlocks(state, new Set(["tc:s1:tool:cmd"]), { agents })[3].html).toContain("tail -1");
  });

  it("keeps the send visible when only final outputs are shown", () => {
    const keys = renderTranscriptBlocks(state, new Set(), { view: OUTPUTS, agents }).map((b) => b.key);
    expect(keys).toEqual(["msg:0", "fold:tc:c1:tool", "tc:s1:tool", "fold:tc:c2:tool", "msg:7"]);
  });

  it("shows the output of a send that failed", () => {
    const failed = { ...state, messages: state.messages.map((m) => m.toolCallId === "s1" && m.role === "tool_result" ? result("s1", "✗ failed to send message: no such agent") : m) };
    const blocks = renderTranscriptBlocks(failed, new Set(), { agents });
    expect(blocks.map((b) => b.key)).toContain("tc:s1:tool_result");
    expect(blocks.find((b) => b.key === "tc:s1:tool").html).toContain("Failed");
  });

  it("fills in a brief written by an earlier call", () => {
    const s = {
      ...initialTranscriptState(),
      messages: [
        { role: "tool", toolName: "write", toolCallId: "w1", args: { path: "/tmp/brief.md", content: "The brief." }, ts: 0 },
        result("w1", "ok"),
        call("s2", "for a in a1b2c3d4 zz; do pru send $a --message-file /tmp/brief.md; done"),
      ],
    };
    const html = renderTranscriptBlocks(s, new Set(), { agents }).find((b) => b.key === "tc:s2:tool").html;
    expect(html).toContain("The brief.");
    expect(html).toContain("to agents");
    expect(html).toContain(">builder</button>, <span class=\"agent-send-target\">zz</span>");
  });
});
