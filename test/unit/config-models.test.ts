import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Config, describeConfigError, loadConfig } from "../../src/core/config.ts";
import type { Who } from "../helpers/launch-model.ts";
import { tempDir } from "../helpers/tmp.ts";

const A = "model-a";
const B = "model-b";
const C = "model-c";
const D = "model-d";
const R = "model-r";
const base: Record<string, unknown> = { claude_model: A };

/** Loaded inside the tests, so a base without the helper fails by assertion. */
async function launchHelper() {
  const mod = await import("../helpers/launch-model.ts").catch(() => null);
  expect(mod?.world).toBeDefined();
  if (mod === null) throw new Error("the launch helper is missing");
  return mod;
}

const EXPECTED: Record<Who, string> = {
  "engineer-1-3": C,
  "engineer-11+": D,
  tl: B,
  em: A,
};

async function resolver() {
  const mod = await import("../../src/core/config.ts");
  expect(mod.resolveModel).toBeDefined();
  return mod.resolveModel;
}

function configOf(raw: Record<string, unknown>): Config {
  const dir = tempDir("devd-models-");
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(raw));
  const res = loadConfig(path);
  if (!res.ok) throw new Error(JSON.stringify(res.error));
  return res.value;
}

function refusal(raw: Record<string, unknown>): string {
  const dir = tempDir("devd-models-");
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(raw));
  const res = loadConfig(path);
  expect(res.ok).toBe(false);
  return res.ok ? "" : describeConfigError(res.error);
}

describe("resolveModel", () => {
  const full = {
    ...base,
    models: { tl: B, engineer: { default: R, feature: { small: C } } },
  };

  test("picks the role setting, then the default", async () => {
    const resolveModel = await resolver();
    const config = configOf(full);
    expect(resolveModel?.(config, "tl")).toBe(B);
    expect(resolveModel?.(config, "engineer")).toBe(R);
    expect(resolveModel?.(config, "em")).toBe(A);
  });

  test("with only claude_model set every role gets it", async () => {
    const resolveModel = await resolver();
    const config = configOf(base);
    expect(resolveModel?.(config, "engineer")).toBe(A);
    expect(resolveModel?.(config, "tl")).toBe(A);
    expect(resolveModel?.(config, "em")).toBe(A);
  });

  test("removing one level at a time falls to the next", async () => {
    const resolveModel = await resolver();
    const noDefault = configOf({ ...base, models: { engineer: { feature: { small: C } } } });
    expect(resolveModel?.(noDefault, "engineer")).toBe(A);
    const noRole = configOf({ ...base, models: { tl: B } });
    expect(resolveModel?.(noRole, "engineer")).toBe(A);
  });
});

describe("the models key at load", () => {
  test.each([
    ["an unknown role", { models: { reviewer: B } }, "models.reviewer"],
    ["an unknown card type", { models: { engineer: { chore: B } } }, "models.engineer.chore"],
    ["an unknown size", { models: { engineer: { bug: { tiny: B } } } }, "models.engineer.bug.tiny"],
    ["an empty model string", { models: { engineer: { default: "" } } }, "models.engineer.default"],
    ["a role value that is a number", { models: { tl: 3 } }, "models.tl"],
  ])("%s is refused and the key is named", (_name, extra, key) => {
    expect(refusal({ ...base, ...extra })).toContain(key);
  });
});

const ALL: readonly Who[] = ["engineer-1-3", "engineer-11+", "tl", "em"];
const LONG: readonly Who[] = ["tl", "em"];

describe("each launch entry point resolves the model", () => {
  // An Engineer start makes a git worktree: test/integration/sessions/launch-model-engineer.test.ts.
  for (const who of ALL) {
    test(`resume: ${who} gets ${EXPECTED[who]} in the argv and the segment`, async () =>
      (await launchHelper()).expectModel("resume", who, EXPECTED[who]));
  }
  for (const who of LONG) {
    test(`spawn: ${who} gets ${EXPECTED[who]} in the argv and the segment`, async () =>
      (await launchHelper()).expectModel("spawn", who, EXPECTED[who]));
  }

  test("spawn: with no models key the EM argv is the fixed one with claude_model", async () => {
    const m = await launchHelper();
    const w = await m.world(undefined);
    expect((await w.launch("spawn", "em")).code).toBe(0);
    expect(m.claudeArgv(w.launches)).toEqual([
      "--session-id",
      m.ID,
      "--remote-control",
      "Dave",
      "--name",
      "Dave",
      "--model",
      A,
      ...m.LONG_LIVED,
      ...m.PERMISSIONS,
      "--append-system-prompt-file",
      join(w.home, ".devd", "roles", "em.md"),
      ...m.DENIED_EM,
      "--tools",
      "Bash",
      "Read",
      "Edit",
      "Write",
      "Agent",
      "ToolSearch",
      "PushNotification",
      "AskUserQuestion",
      "Artifact",
      "--disable-slash-commands",
      "--strict-mcp-config",
      "--",
    ]);
  });

  test("resume: with no models key the EM argv is the fixed one with claude_model", async () => {
    const m = await launchHelper();
    const w = await m.world(undefined);
    expect((await w.launch("resume", "em")).code).toBe(0);
    expect(m.claudeArgv(w.launches)).toEqual([
      "--resume",
      m.ID,
      "--system-prompt-snapshot",
      "off",
      "--remote-control",
      "Dave",
      "--name",
      "Dave",
      "--model",
      A,
      ...m.LONG_LIVED,
      ...m.PERMISSIONS,
      "--append-system-prompt-file",
      join(w.home, ".devd", "roles", "em.md"),
      ...m.DENIED_EM,
      "--tools",
      "Bash",
      "Read",
      "Edit",
      "Write",
      "Agent",
      "ToolSearch",
      "PushNotification",
      "AskUserQuestion",
      "Artifact",
      "--disable-slash-commands",
      "--strict-mcp-config",
      "--",
    ]);
  });
});
