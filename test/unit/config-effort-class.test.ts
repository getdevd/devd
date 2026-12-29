import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Config,
  describeConfigError,
  type EffortLevel,
  loadConfig,
} from "../../src/core/config.ts";
import type { EffortWho } from "../helpers/launch-model.ts";
import { tempDir } from "../helpers/tmp.ts";

const base: Record<string, unknown> = { claude_model: "model-a" };

/** Loaded inside the tests, so a base without the helper fails by assertion. */
async function launchHelper() {
  const mod = await import("../helpers/launch-model.ts").catch(() => null);
  expect(mod?.expectEffort).toBeDefined();
  if (mod === null) throw new Error("the launch helper is missing");
  return mod;
}

async function resolver() {
  const mod = await import("../../src/core/config.ts");
  expect(mod.launchEffort).toBeDefined();
  return mod.launchEffort;
}

function load(raw: Record<string, unknown>) {
  const dir = tempDir("devd-effort-");
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(raw));
  return loadConfig(path);
}

function configOf(effort: unknown): Config {
  const res = load({ ...base, effort });
  expect(res.ok ? "" : describeConfigError(res.error)).toBe("");
  if (!res.ok) throw new Error("config refused");
  return res.value;
}

describe("launchEffort", () => {
  test("picks the role setting, then the class, then the default", async () => {
    const launchEffort = await resolver();
    const config = configOf({
      tl: "high",
      engineer: { default: "low", "1-3": "medium", "11+": "xhigh" },
    });
    expect(launchEffort(config, "tl")).toBe("high");
    expect(launchEffort(config, "engineer", "1-3")).toBe("medium");
    expect(launchEffort(config, "engineer", "4-10")).toBe("low");
    expect(launchEffort(config, "engineer", "11+")).toBe("xhigh");
    expect(launchEffort(config, "em")).toBe("medium");
  });

  test("removing one level at a time falls to the next", async () => {
    const launchEffort = await resolver();
    const noClass = configOf({ engineer: { default: "low", "11+": "xhigh" } });
    expect(launchEffort(noClass, "engineer", "1-3")).toBe("low");
    const noDefault = configOf({ engineer: { "4-10": "high" } });
    expect(launchEffort(noDefault, "engineer", "1-3")).toBeUndefined();
    expect(launchEffort(configOf({}), "engineer", "1-3")).toBeUndefined();
  });

  const cases: [
    string,
    Record<string, unknown>,
    "em" | "tl" | "engineer",
    EffortLevel | undefined,
  ][] = [
    ["strings only: em", { em: "low", tl: "max", engineer: "high" }, "em", "low"],
    ["strings only: tl", { em: "low", tl: "max", engineer: "high" }, "tl", "max"],
    ["strings only: engineer", { em: "low", tl: "max", engineer: "high" }, "engineer", "high"],
    ["engineer default low", { engineer: { default: "low" } }, "engineer", "low"],
    ["engineer only 1-3", { engineer: { "1-3": "medium" } }, "engineer", undefined],
    ["tl default high", { tl: { default: "high" } }, "tl", "high"],
  ];
  test.each(cases)("without a class: %s", async (_name, effort, role, expected) => {
    const launchEffort = await resolver();
    expect(launchEffort(configOf(effort), role)).toBe(expected);
  });

  test("a role with no card skips the class level", async () => {
    const launchEffort = await resolver();
    const config = configOf({ tl: { default: "high", "1-3": "low" } });
    expect(launchEffort(config, "tl", "1-3")).toBe("high");
  });
});

describe("the effort key at load", () => {
  test.each([
    ["an unknown card class", { engineer: { "5-7": "low" } }, "effort.engineer.5-7"],
    ["an unknown level", { engineer: { default: "extreme" } }, "effort.engineer.default"],
    ["an unknown level for a role", { tl: "extreme" }, "effort.tl"],
    ["a role value that is a number", { em: 3 }, "effort.em"],
  ])("%s is refused and the key is named", (_name, effort, key) => {
    const res = load({ ...base, effort });
    expect(res.ok).toBe(false);
    expect(res.ok ? "" : describeConfigError(res.error)).toContain(key);
  });
});

const EXPECTED: Record<EffortWho, string> = {
  "engineer-1-3": "medium",
  "engineer-4-10": "low",
  "engineer-11+": "xhigh",
  tl: "high",
  em: "medium",
};
const ALL: readonly EffortWho[] = ["engineer-1-3", "engineer-4-10", "engineer-11+", "tl", "em"];

describe("each launch entry point resolves the effort", () => {
  // An Engineer start makes a git worktree: test/integration/sessions/launch-effort-class.test.ts.
  for (const who of ALL) {
    test(`resume: ${who} gets ${EXPECTED[who]} in the argv and the segment`, async () =>
      (await launchHelper()).expectEffort("resume", who, EXPECTED[who]));
  }
  test("worker resume: tl gets high in the argv and the segment", async () =>
    (await launchHelper()).expectEffort("worker-resume", "tl", "high"));

  test("spawn: tl gets high in the argv and the segment", async () =>
    (await launchHelper()).expectEffort("spawn", "tl", "high"));

  const TL_TAIL = (home: string) => [
    "--permission-mode",
    "bypassPermissions",
    "--allow-dangerously-skip-permissions",
    "--append-system-prompt-file",
    join(home, ".devd", "roles", "tl.md"),
    "--disallowedTools",
    "Bash(git push:*)",
    "Bash(gh pr create:*)",
    "Bash(gh pr merge:*)",
    "Bash(git config core.hooksPath:*)",
    "Artifact",
    "SendFeedback",
    "Workflow",
    "AskUserQuestion",
    "ScheduleWakeup",
    "ReportFindings",
    "ReadNotifications",
    "ListAgents",
    "Skill",
    "--tools",
    "Bash",
    "Read",
    "Edit",
    "Write",
    "Agent",
    "--disable-slash-commands",
    "--strict-mcp-config",
    "--",
  ];
  const LOW = [
    "--model",
    "model-a",
    "--effort",
    "low",
    "--settings",
    '{"env":{"CLAUDE_CODE_EFFORT_LEVEL":"low"}}',
    "--autocompact",
    "150000",
  ];

  test("spawn: with string-only effort the TL argv is the fixed one", async () => {
    const m = await launchHelper();
    const w = await m.world(undefined, undefined, undefined, undefined, { effort: { tl: "low" } });
    expect((await w.launch("spawn", "tl")).code).toBe(0);
    expect(m.claudeArgv(w.launches)).toEqual([
      "--session-id",
      m.ID,
      "--remote-control",
      "tl:P",
      ...LOW,
      ...TL_TAIL(w.home),
    ]);
  });

  test("resume: with string-only effort the TL argv is the fixed one", async () => {
    const m = await launchHelper();
    const w = await m.world(undefined, undefined, undefined, undefined, { effort: { tl: "low" } });
    expect((await w.launch("resume", "tl")).code).toBe(0);
    expect(m.claudeArgv(w.launches)).toEqual([
      "--resume",
      m.ID,
      "--system-prompt-snapshot",
      "off",
      "--remote-control",
      "tl:P",
      ...LOW,
      ...TL_TAIL(w.home),
    ]);
  });
});
