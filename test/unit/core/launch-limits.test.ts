import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../../src/core/config.ts";
import { tempDir } from "../../helpers/tmp.ts";

function write(json: unknown): string {
  const path = join(tempDir(), "config.json");
  writeFileSync(path, JSON.stringify(json));
  return path;
}

/** Loaded inside each test, so a base without `launchLimits` fails by assertion. */
async function limitsOf() {
  const mod = await import("../../../src/core/config.ts");
  expect(mod.launchLimits).toBeDefined();
  return mod.launchLimits;
}

describe("sessions config and launchLimits", () => {
  const load = (json: unknown) => {
    const res = loadConfig(write(json));
    if (!res.ok) throw new Error("config refused");
    return res.value;
  };
  const problemKeys = (json: unknown) => {
    const res = loadConfig(write(json));
    return !res.ok && res.error.kind === "invalid" ? res.error.problems.map((p) => p.key) : null;
  };

  test("with no sessions key a TL and an EM get 150000 and 80, an Engineer gets nothing", async () => {
    const launchLimits = await limitsOf();
    const config = load({});
    const long = { contextTokens: 150000, autocompactPercent: 80 };
    expect(launchLimits(config, "tl")).toEqual(long);
    expect(launchLimits(config, "em")).toEqual({ ...long, chiefName: "Dave" });
    expect(launchLimits(config, "engineer")).toEqual({});
  });

  test("a set value overrides the default of its role only", async () => {
    const launchLimits = await limitsOf();
    const config = load({
      sessions: { tl: { context_tokens: 250000 }, engineer: { autocompact_percent: 60 } },
    });
    expect(launchLimits(config, "tl")).toEqual({ contextTokens: 250000, autocompactPercent: 80 });
    expect(launchLimits(config, "em")).toEqual({
      contextTokens: 150000,
      autocompactPercent: 80,
      chiefName: "Dave",
    });
    expect(launchLimits(config, "engineer")).toEqual({ autocompactPercent: 60 });
  });

  test.each([
    [{ tl: { context_tokens: 99999 } }, "sessions.tl.context_tokens"],
    [{ tl: { context_tokens: 1000001 } }, "sessions.tl.context_tokens"],
    [{ em: { autocompact_percent: 0 } }, "sessions.em.autocompact_percent"],
    [{ em: { autocompact_percent: 101 } }, "sessions.em.autocompact_percent"],
    [{ tl: { window: 1 } }, "sessions.tl.window"],
  ])("%p is refused naming the key", (sessions, key) => {
    expect(problemKeys({ sessions })).toEqual([key]);
  });
});
