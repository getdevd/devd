import { expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { LinearId } from "../../../src/core/ids.ts";
import { claudeLaunch } from "../../../src/sessions/claude/launch.ts";
import { macosLaunch } from "../../../src/sessions/macos/launch.ts";
import type { SessionSpec, SessionTarget } from "../../../src/sessions/runner.ts";

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";
const HOME = "/Users/u";
const sandbox = {
  gitFolder: "/locks/codex-private-x",
  gitBin: "/locks/codex-git-x",
  allowedHosts: ["example.test"],
};

const specOf = (target: SessionTarget): SessionSpec => ({
  target,
  cwd: "/repo/.devd/worktrees/A-1",
  extraWritable: ["/data/x"],
  rolePromptFile: "/home/u/.devd/roles/engineer.md",
  firstMessage: "Start card A-1.",
  sessionId: ID,
  env: { HOME, PATH: "/usr/bin:/bin" },
  tools: { mcpServers: {}, allowedTools: [] },
});

const ENGINEER: SessionTarget = { role: "engineer", card: LinearId.parse("A-1") };

/** The values of the `--settings` arguments of a launch's arguments. */
const Settings = z.looseObject({
  env: z.record(z.string(), z.string()).optional(),
  sandbox: z.looseObject({ enabled: z.boolean() }).optional(),
});

function settingsOf(args: readonly string[]) {
  return args.flatMap((a, i) =>
    args[i - 1] === "--settings" ? [Settings.parse(JSON.parse(a))] : [],
  );
}

test("an ordinary Engineer gets one --settings value with the sandbox", () => {
  const plan = macosLaunch(specOf(ENGINEER), { sessionId: ID, model: "m", sandbox });
  const all = settingsOf(plan.args);
  expect(all).toHaveLength(1);
  expect(all[0]).toEqual({
    sandbox: {
      enabled: true,
      allowUnsandboxedCommands: false,
      filesystem: {
        allowWrite: [
          "/repo/.devd/worktrees/A-1",
          "/data/x",
          "/locks/codex-private-x",
          ["", "tmp", "claude"].join("/"),
          join(HOME, ".bun/install/cache"),
          join(HOME, ".npm"),
          join(HOME, ".cache"),
          join(HOME, "Library/Caches"),
        ],
        denyWrite: ["/repo/.devd/worktrees/A-1/.git"],
      },
      network: {
        strictAllowlist: true,
        allowedDomains: [
          "github.com",
          "api.github.com",
          "codeload.github.com",
          "objects.githubusercontent.com",
          "registry.npmjs.org",
          "registry.yarnpkg.com",
          "pypi.org",
          "files.pythonhosted.org",
          "example.test",
        ],
      },
    },
  });
});

test("the git wrapper folder goes to the relay, not to the launch PATH", () => {
  const plan = macosLaunch(specOf(ENGINEER), { sessionId: ID, model: "m", sandbox });
  expect(plan.env.PATH?.split(":")).not.toContain(sandbox.gitBin);
  const at = plan.args.indexOf("relay");
  expect(plan.args.slice(at - 1, at + 5)).toEqual([
    "devd",
    "relay",
    "--path-prefix",
    sandbox.gitBin,
    "--",
    "claude",
  ]);
  expect(plan.args.indexOf("--model")).toBeGreaterThan(at);
});

test("with an effort level the same value also holds the effort variable", () => {
  const plan = macosLaunch(specOf(ENGINEER), {
    sessionId: ID,
    model: "m",
    sandbox,
    effort: "high",
  });
  const all = settingsOf(plan.args);
  expect(all).toHaveLength(1);
  expect(all[0]?.env).toEqual({ CLAUDE_CODE_EFFORT_LEVEL: "high" });
  expect(all[0]?.sandbox?.enabled).toBe(true);
});

test.each([
  ["a verifier", { ...ENGINEER, verifier: true }],
  ["a tester", { ...ENGINEER, tester: true }],
  ["a TL", { role: "tl", project: "p" }],
  ["an EM", { role: "em" }],
] satisfies [string, SessionTarget][])("%s gets no sandbox key", (_name, target) => {
  const plan = macosLaunch(specOf(target), { sessionId: ID, model: "m", sandbox });
  expect(settingsOf(plan.args)).toEqual([]);
  expect(plan.env.PATH?.split(":")).not.toContain(sandbox.gitBin);
  expect(plan.args).not.toContain("relay");
});

test("the Linux launch of the same Engineer gets no sandbox key", () => {
  const plan = claudeLaunch(specOf(ENGINEER), { sessionId: ID, model: "m" });
  expect(plan.args.join(" ")).not.toContain('"sandbox"');
});
