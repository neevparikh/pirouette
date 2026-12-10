import { describe, it, expect } from "vitest";
import { agentSendSucceeded, briefFilesWritten, parseAgentSends } from "../agent-send.js";

const send = (target, text, extra = {}) => ({ target, text, followUp: false, asUser: false, attach: [], ...extra });

describe("parseAgentSends", () => {
  it.each([
    [`pru send a1b2c3d4 "Done: pushed #12."`, [send("a1b2c3d4", "Done: pushed #12.")]],
    [`pru send a1b2c3d4 'it\\'s' `, null],
    [`pru send a1b2c3d4 'single quoted' 2>&1 | tail -1`, [send("a1b2c3d4", "single quoted")]],
    [`pru send helper --follow-up "costs \\$3" >/dev/null`, [send("helper", "costs $3", { followUp: true })]],
    [`export PATH=$HOME/.local/bin:$PATH; cd /tmp && pru send a1 "hi"`, [send("a1", "hi")]],
    [`~/.npm-global/bin/pru send a1 --as-user --attach /tmp/x.png "see"`, [send("a1", "see", { asUser: true, attach: ["/tmp/x.png"] })]],
    [`pru send a1 "one"; pru send b2 "two" | tail -1`, [send("a1", "one"), send("b2", "two")]],
    [`pru send a1 "multi\nline"`, [send("a1", "multi\nline")]],
  ])("parses %s", (cmd, expected) => {
    expect(parseAgentSends(cmd)).toEqual(expected);
  });

  it("reads a brief written by a heredoc in the same command", () => {
    const cmd = `cat > /tmp/brief.md <<'EOF'\nDo the thing.\n\n- with \`code\` and $vars\nEOF\npru send a1 --message-file /tmp/brief.md 2>&1 | tail -1`;
    expect(parseAgentSends(cmd)).toEqual([send("a1", "Do the thing.\n\n- with `code` and $vars\n")]);
    const viaCat = `cat > /tmp/b.md <<'EOF'\nHi\nEOF\npru send a1 "$(cat /tmp/b.md)"`;
    expect(parseAgentSends(viaCat)).toEqual([send("a1", "Hi")]);
  });

  it("leaves a brief written elsewhere for the transcript to find", () => {
    expect(parseAgentSends(`pru send a1 -f /tmp/brief.md`)).toEqual([
      send("a1", null, { messageFile: "/tmp/brief.md" }),
    ]);
    expect(parseAgentSends(`pru send a1 "$(cat /tmp/brief.md)"`)).toEqual([
      send("a1", null, { messageFile: "/tmp/brief.md" }),
    ]);
  });

  it("expands a loop over recipients", () => {
    const cmd = `cat > /tmp/r.md <<'EOF'\nReview it.\nEOF\nfor a in e1 e2 e3; do pru send $a --message-file /tmp/r.md 2>&1 | tail -1; done`;
    expect(parseAgentSends(cmd)?.map((s) => s.target)).toEqual(["e1", "e2", "e3"]);
  });

  it.each([
    [`pru send a1 "hi"; sleep 60; pru list | grep a1`],
    [`pru send a1 "hi" && pru watch pr 3 --note "x"`],
    [`git push && pru send a1 "pushed"`],
    [`pru send a1 "hi" > /tmp/out.txt`],
    [`pru send a1 "hi" | tee log`],
    [`pru send a1 "hi" &`],
    [`pru send a1 "head is $(git rev-parse HEAD)"`],
    [`pru send a1 "head is \`git rev-parse HEAD\`"`],
    [`cat > /tmp/b.md <<EOF\nhead $(git rev-parse HEAD)\nEOF\npru send a1 -f /tmp/b.md`],
    [`cat > /tmp/notes.md <<'EOF'\nunrelated\nEOF\npru send a1 "hi"`],
    [`for a in x y; do pru send $a "hi"; rm -rf /; done`],
    [`pru list`],
    [`pru send a1 "unterminated`],
    [`ls`],
  ])("rejects %s", (cmd) => {
    expect(parseAgentSends(cmd)).toBeNull();
  });
});

describe("briefFilesWritten", () => {
  it("finds heredoc writes in a command that does other things", () => {
    const files = briefFilesWritten({ command: `mkdir -p /tmp/x\ncat > /tmp/x/b.md <<'EOF'\nBrief\nEOF\ngit status` });
    expect([...files]).toEqual([["/tmp/x/b.md", "Brief\n"]]);
    expect(briefFilesWritten({ command: "ls" })).toBeNull();
  });
});

describe("agentSendSucceeded", () => {
  it.each([
    [{ content: "✓ message sent to a1 as agent b2" }, true],
    [{ content: "" }, true],
    [{ content: "✓ message sent to a1\n✓ message sent to b2\n" }, true],
    [{ content: "✗ failed to send message: 404", isError: false }, false],
    [{ content: "✓ message sent to a1", isError: true }, false],
  ])("%j → %s", (result, ok) => {
    expect(agentSendSucceeded(result)).toBe(ok);
  });
});
