import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps, InitRunner } from "../../../src/cli/deps.ts";
import { initCommand } from "../../../src/cli/init.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { launchLimits } from "../../../src/core/config.ts";
import { claudeArgs } from "../../../src/sessions/claude/launch.ts";
import type { SessionSpec } from "../../../src/sessions/runner.ts";
import { trackerByKind } from "../../../src/trackers/file.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { schedulerDeps } from "../../helpers/init-scheduler.ts";
import { tempDir } from "../../helpers/tmp.ts";

const RUNNER: InitRunner = {
  os: "linux",
  has: () => true,
  claudeLoggedIn: async () => true,
  run: async (argv) =>
    argv[0] === "git" && argv[1] === "remote"
      ? { code: 0, stdout: "git@github.com:acme/widgets.git\n" }
      : argv[0] === "git"
        ? { code: 0, stdout: "/r/acme/widgets\n" }
        : { code: 0, stdout: '{"permissions":{"push":true}}' },
};

const ASKED = "bypass permissions mode";
const TRACKER = ["file", "App", "", "APP", ""];

/** One home for several runs; each run answers its questions from `answers`, in order. */
function world(claudeSettings?: object) {
  const root = tempDir();
  mkdirSync(join(root, ".devd"), { recursive: true });
  const cfg = join(root, ".devd", "config.json");
  writeFileSync(cfg, `${JSON.stringify({ claude_model: "claude-sonnet-5-5" })}\n`);
  if (claudeSettings !== undefined) {
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(join(root, ".claude", "settings.json"), JSON.stringify(claudeSettings));
  }
  const clock = new FakeClock(1_000);
  return {
    cfg,
    stored: () => JSON.parse(readFileSync(cfg, "utf8")),
    async init(answers: string[]) {
      const asked: string[] = [];
      const queue = [...answers];
      const base = depsFor(
        { home: root, clock, env: { PATH: "/opt/bin:/usr/bin" } },
        () => {},
        () => {},
      );
      const deps: CliDeps = {
        ...base,
        ...schedulerDeps(),
        initRunner: RUNNER,
        initKeyIo: {
          isTTY: () => true,
          prompt: async () => {
            throw new Error("a key was asked");
          },
          read: async () => null,
        },
        initLinearIo: {
          ask: async (q) => {
            asked.push(q);
            return queue.shift() ?? "";
          },
          api: () => {
            throw new Error("no Linear call");
          },
        },
        tracker: trackerByKind(() => {
          throw new Error("no Linear tracker");
        }, clock),
      };
      return { code: await initCommand([], deps), asked: asked.filter((q) => q.includes(ASKED)) };
    },
  };
}

const spec: SessionSpec = {
  target: { role: "tl", project: "p" },
  cwd: "/w",
  rolePromptFile: "/r.md",
  firstMessage: "hi",
  env: {},
  tools: { mcpServers: {}, allowedTools: [] },
};

/** The `--settings` value that a launch builds from a config, as an object; empty when there is none. */
function settingsOf(config: { claude_bypass_accepted?: boolean }): Record<string, unknown> {
  const limits = launchLimits(config, "tl");
  const args = claudeArgs(spec, "id", "m", false, limits, undefined);
  const at = args.indexOf("--settings");
  return at < 0 ? {} : z.record(z.string(), z.unknown()).parse(JSON.parse(args[at + 1] ?? "{}"));
}

test("yes is stored, the launch holds the setting, and a second init does not ask", async () => {
  const w = world();
  const first = await w.init(["yes", ...TRACKER]);
  expect(first.code).toBe(0);
  expect(first.asked).toHaveLength(1);
  expect(w.stored().claude_bypass_accepted).toBe(true);
  expect(settingsOf(w.stored()).skipDangerousModePermissionPrompt).toBe(true);
  const second = await w.init([...TRACKER]);
  expect(second.asked).toHaveLength(0);
  expect(w.stored().claude_bypass_accepted).toBe(true);
});

const REFUSED: [string, string[]][] = [
  ["no", ["no"]],
  ["an empty answer", [""]],
  ["an unknown word", ["maybe"]],
  ["the end of the input", []],
];

for (const [name, answers] of REFUSED) {
  test(`${name}: init fails and the config holds no yes`, async () => {
    const w = world();
    const run = await w.init([...answers]);
    expect(run.code).not.toBe(0);
    expect(run.asked).toHaveLength(1);
    expect(w.stored().claude_bypass_accepted).toBeUndefined();
  });
}

test("Claude user settings that hold the setting: init does not ask", async () => {
  const w = world({ skipDangerousModePermissionPrompt: true });
  const run = await w.init([...TRACKER]);
  expect(run.code).toBe(0);
  expect(run.asked).toHaveLength(0);
  expect(w.stored().claude_bypass_accepted).toBeUndefined();
});

test("without a stored yes the launch arguments do not hold the setting", () => {
  expect(settingsOf({})).toEqual({});
  expect(settingsOf({ claude_bypass_accepted: false })).toEqual({});
});

test("a later refused answer keeps the stored yes", async () => {
  const w = world();
  const run = await w.init(["yes", "file", "App", "", "a b"]);
  expect(run.code).not.toBe(0);
  expect(w.stored().claude_bypass_accepted).toBe(true);
  const again = await w.init([...TRACKER]);
  expect(again.asked).toHaveLength(0);
});
