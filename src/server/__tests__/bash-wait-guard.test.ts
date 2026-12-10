/**
 * Tests for refusing `bash` calls that sit and wait.
 *
 * The parser decides what runs in the foreground, so most of these are
 * command strings with the answer they should get. The cases come from
 * commands agents actually ran: the waits to refuse, and the many `sleep`s
 * that are fine because they are backgrounded, quoted for another program
 * or inside a heredoc.
 */
import { DefaultResourceLoader, createEventBus, getAgentDir } from "@earendil-works/pi-coding-agent";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  bashWaitGuidance,
  createBashWaitGuardExtension,
  decideBashWait,
  DEFAULT_MAX_FOREGROUND_WAIT_SECONDS,
  findForegroundWait,
  parseDuration,
  resolveBashWaitPolicy,
  type BashWaitPolicy,
} from "../bash-wait-guard.js";

const POLICY: BashWaitPolicy = { maxForegroundSeconds: 5 };

const seconds = (command: string) => findForegroundWait(command)?.seconds;

describe("resolveBashWaitPolicy", () => {
  it("defaults to 5s", () => {
    const { policy, warnings } = resolveBashWaitPolicy(undefined, {});
    expect(policy.maxForegroundSeconds).toBe(DEFAULT_MAX_FOREGROUND_WAIT_SECONDS);
    expect(warnings).toEqual([]);
  });

  it("reads config, lets the environment override it, and accepts 0 to turn it off", () => {
    expect(resolveBashWaitPolicy({ max_foreground_seconds: "10" }, {}).policy.maxForegroundSeconds).toBe(10);
    expect(
      resolveBashWaitPolicy({ max_foreground_seconds: 10 }, { PIROUETTE_BASH_MAX_WAIT_SECONDS: "0" }).policy
        .maxForegroundSeconds,
    ).toBe(0);
  });

  it("ignores bad values with a warning", () => {
    const { policy, warnings } = resolveBashWaitPolicy({ max_foreground_seconds: "soon" }, {});
    expect(policy.maxForegroundSeconds).toBe(DEFAULT_MAX_FOREGROUND_WAIT_SECONDS);
    expect(warnings).toHaveLength(1);
  });
});

describe("parseDuration", () => {
  it.each([
    ["30", 30],
    ["1.5", 1.5],
    ["2m", 120],
    ["1h", 3600],
    ["infinity", Infinity],
    ["$x", null],
  ])("%s -> %s", (text, expected) => {
    expect(parseDuration(text)).toBe(expected);
  });
});

describe("findForegroundWait", () => {
  it.each([
    // Plain waits.
    ["sleep 30", 30],
    ["sleep 30; tail -n 20 /tmp/build.log", 30],
    ["cd /repo && sleep 2m && git status", 120],
    ["sleep 2; sleep 2; sleep 2", 6],
    ["sleep $delay", Infinity],
    ["sleep infinity", Infinity],
    ["pru send abc123 --message-file /tmp/brief.md; sleep 60; pru list | grep abc123", 60],
    // Started in the background, then waited on in the foreground.
    ["(setsid bash -c 'make build' > /tmp/b.log 2>&1 &); sleep 20; tail -3 /tmp/b.log", 20],
    ["setsid ./login.sh > /tmp/l.log 2>&1 & sleep 8; cat /tmp/l.log", 8],
    ["sleep 30 & wait", 30],
    // Polling loops.
    ["for i in $(seq 1 40); do grep -q done /tmp/x.log && break; sleep 10; done", Infinity],
    ["while ! curl -sf localhost:8000; do sleep 1; done", Infinity],
    ["until test -f /tmp/done; do sleep 0.5; done", Infinity],
    ["for f in a b c; do sleep 3; done", 9],
    // Following output.
    ["gh pr checks 12 --watch", Infinity],
    ["gh run watch 123", Infinity],
    ["gh event listen --resource https://github.com/o/r/pull/1 --event x", Infinity],
    ["gh event listen --resource https://github.com/o/r/pull/1 --timeout 30m", 1800],
    ["tail -f /tmp/server.log", Infinity],
    ["tail -n 50 -F /tmp/server.log | grep ERROR", Infinity],
    ["watch -n 5 kubectl get pods", Infinity],
    ["read -t 30 line", 30],
    // `timeout` bounds what it wraps.
    ["timeout 3 tail -f /tmp/server.log", 3],
    ["timeout 20 bash -c 'until curl -sf localhost:8000; do sleep 1; done'", 20],
    // Commands that run the wait in the foreground somewhere else.
    ["bash -c 'sleep 30; echo hi'", 30],
    ["ssh -o ConnectTimeout=10 box 'sleep 60; tail -2 run.log'", 60],
    ["ssh box 'nohup ./run.sh > run.log 2>&1 &'; sleep 30; ssh box 'tail run.log'", 30],
    ['python3 -c "import time; time.sleep(30)"', 30],
    ['python3 -c "import time\nwhile True: time.sleep(1)"', Infinity],
    ["echo $(sleep 10; date)", 10],
    ["if true; then sleep 10; fi", 10],
    ["{ sleep 6; }", 6],
    ["time (sleep 7)", 7],
  ])("waits: %s", (command, expected) => {
    expect(seconds(command)).toBe(expected);
  });

  it.each([
    // Short pauses.
    ["kill 123; sleep 2; ./restart.sh", 2],
    ["sleep 1", 1],
    // Backgrounded.
    ["setsid bash -c 'sleep 30; echo done' > /tmp/x.log 2>&1 & echo started", 0],
    ["(setsid bash -c 'while true; do ./push; sleep 1200; done' > /tmp/p.log 2>&1 &)", 0],
    ["for k in 0 1; do sleep 300 & done; echo started", 0],
    ["while true; do sleep 60; date; done &", 0],
    ["nohup sleep 300 > /dev/null 2>&1 &", 0],
    ["setsid -f bash -c 'sleep 30'", 0],
    // Quoted for another program, which runs it later or elsewhere.
    ["pru watch cmd 'sleep 30; make test'", 0],
    ["pru watch cmd 'gh run watch 123 --exit-status -i 5'", 0],
    // Asking for usage.
    ["gh run watch --help | grep interval", 0],
    ["gh pr checks --watch --help", 0],
    ["watch -h", 0],
    ["kubectl get pods --help", 0],
    ["pru watch until 'until test -f /tmp/done; do sleep 5; done'", 0],
    ["docker run -d --name t img sleep infinity", 0],
    ["echo 'sleep 30'", 0],
    ["grep -rn 'sleep(' src", 0],
    // Data, not commands.
    ["cat > /tmp/s.sh <<'EOF'\nsleep 30\nfor i in 1 2; do sleep 5; done\nEOF\nchmod +x /tmp/s.sh", 0],
    ["python3 - <<'EOF'\nimport time\nprint(\"don't\")\ntime.sleep(30)\nEOF", 0],
    ['pru send abc "$(cat <<\'EOF\'\nDon\'t sleep 30 here.\nEOF\n)"', 0],
    ["git commit -m 'sleep 30'", 0],
    ["# sleep 30\nls", 0],
    // Functions only run when called.
    ["wait_for() { sleep 30; }; echo defined", 0],
    // Loops without waits.
    ["for f in *.log; do wc -l $f; done", 0],
    ["case $x in a) sleep 30;; esac", 0],
  ])("doesn't wait: %s", (command, expected) => {
    expect(seconds(command)).toBe(expected);
  });

  it("gives up, and so lets the command run, when it can't parse it", () => {
    expect(findForegroundWait("echo 'unterminated")).toBeNull();
    expect(findForegroundWait("sleep 30 )")).toBeNull();
  });
});

describe("decideBashWait", () => {
  it("blocks at the threshold and allows below it", () => {
    expect(decideBashWait(POLICY, "sleep 5")).not.toBeNull();
    expect(decideBashWait(POLICY, "sleep 4")).toBeNull();
  });

  it("says what it found and points at watches and ending the turn", () => {
    const decision = decideBashWait(POLICY, "sleep 30; tail /tmp/x.log")!;
    expect(decision.reason).toContain("`sleep 30`");
    expect(decision.reason).toContain("about 30s");
    expect(decision.reason).toContain("pru watch cmd");
    expect(decision.reason).toContain("end your turn");
  });

  it("describes a polling loop", () => {
    const decision = decideBashWait(POLICY, "while true; do sleep 10; done")!;
    expect(decision.reason).toContain("no end");
    expect(decision.reason).toContain("`while` loop");
  });

  it("does nothing when turned off", () => {
    expect(decideBashWait({ maxForegroundSeconds: 0 }, "sleep 600")).toBeNull();
    expect(bashWaitGuidance({ maxForegroundSeconds: 0 })).toBeNull();
  });
});

describe("bashWaitGuidance", () => {
  it("names the threshold and the alternatives", () => {
    const text = bashWaitGuidance(POLICY)!;
    expect(text).toContain("5s");
    expect(text).toContain("pru watch cmd");
    expect(text).toContain("end your turn");
  });
});

describe("createBashWaitGuardExtension", () => {
  async function loadToolCallHandler() {
    const cwd = await mkdtemp(path.join(tmpdir(), "pirouette-wait-guard-"));
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: getAgentDir(),
      eventBus: createEventBus(),
      extensionFactories: [createBashWaitGuardExtension(POLICY)],
      extensionsOverride: (base) => ({
        ...base,
        extensions: base.extensions.filter((e) => e.path.includes("bash-wait-guard")),
      }),
    });
    await loader.reload();
    const { extensions } = loader.getExtensions();
    expect(extensions).toHaveLength(1);
    return extensions[0].handlers.get("tool_call")![0];
  }

  it("blocks a waiting bash call with pi's block result", async () => {
    const onToolCall = await loadToolCallHandler();
    const result = await onToolCall(
      { type: "tool_call", toolCallId: "1", toolName: "bash", input: { command: "sleep 30" } } as never,
      {} as never,
    );
    expect(result).toMatchObject({ block: true });
    expect((result as { reason: string }).reason).toContain("pru watch");
  });

  it("lets other commands and other tools through", async () => {
    const onToolCall = await loadToolCallHandler();
    for (const event of [
      { type: "tool_call", toolCallId: "2", toolName: "bash", input: { command: "ls" } },
      { type: "tool_call", toolCallId: "3", toolName: "write", input: { path: "a.sh", content: "sleep 30" } },
    ]) {
      expect(await onToolCall(event as never, {} as never)).toBeUndefined();
    }
  });
});
