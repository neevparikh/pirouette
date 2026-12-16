import { describe, expect, it } from "vitest";

import { buildLaunchBody } from "../launch.js";

const INSIDE = { PI_SESSION_FILE: "/d/sessions/captain-a1b2c3d4/s.jsonl" } as NodeJS.ProcessEnv;

describe("buildLaunchBody", () => {
  it("names the calling agent as the launcher from inside one", () => {
    expect(buildLaunchBody("helper", { project: "proj", thinking: "off" }, INSIDE)).toEqual({
      name: "helper",
      projectName: "proj",
      model: undefined,
      thinkingLevel: "off",
      launchedBy: "a1b2c3d4",
    });
  });

  it("names no launcher from a human shell", () => {
    expect(buildLaunchBody("helper", {}, {} as NodeJS.ProcessEnv)).not.toHaveProperty("launchedBy");
  });

  it("carries the first message when one is given", () => {
    expect(buildLaunchBody("helper", {}, INSIDE, "do the thing")).toMatchObject({
      launchedBy: "a1b2c3d4",
      message: "do the thing",
    });
    expect(buildLaunchBody("helper", {}, INSIDE)).not.toHaveProperty("message");
  });

  it("passes --under through alongside the launcher", () => {
    expect(buildLaunchBody("helper", { under: "docs-captain" }, INSIDE)).toMatchObject({
      launchedBy: "a1b2c3d4",
      under: "docs-captain",
    });
    expect(buildLaunchBody("helper", {}, INSIDE)).not.toHaveProperty("under");
  });
});
