import { describe, expect, it } from "vitest";

import { reparentTarget } from "../reparent.js";

const INSIDE = { PI_SESSION_FILE: "/d/sessions/captain-a1b2c3d4/s.jsonl" } as NodeJS.ProcessEnv;
const OUTSIDE = {} as NodeJS.ProcessEnv;

describe("reparentTarget", () => {
  it("uses --under when given", () => {
    expect(reparentTarget({ under: "docs-captain" }, OUTSIDE)).toBe("docs-captain");
  });

  it("defaults to the calling agent, as does --under self", () => {
    expect(reparentTarget({}, INSIDE)).toBe("a1b2c3d4");
    expect(reparentTarget({ under: "self" }, INSIDE)).toBe("a1b2c3d4");
  });

  it("returns null for --top", () => {
    expect(reparentTarget({ top: true }, INSIDE)).toBeNull();
  });

  it("refuses no target from a human shell, and --top with --under", () => {
    expect(() => reparentTarget({}, OUTSIDE)).toThrow(/--under/);
    expect(() => reparentTarget({ top: true, under: "x" }, INSIDE)).toThrow(/not both/);
  });
});
