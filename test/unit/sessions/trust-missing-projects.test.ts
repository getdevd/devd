import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InitRunner } from "../../../src/cli/deps.ts";
import { initCommand } from "../../../src/cli/init.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { trustWorktree } from "../../../src/sessions/claude/trust.ts";
import type { SessionSpec } from "../../../src/sessions/runner.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { acceptBypassMode } from "../../helpers/init-scheduler.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const OTHER_KEYS = { userID: "u1", oauthAccount: { emailAddress: "a@b.c" }, theme: "dark" };

function world(config: string) {
  const home = tempDir();
  acceptBypassMode(home);
  const path = join(home, ".claude.json");
  writeFileSync(path, config);
  const clock = new FakeClock(1_000);
  const trust = (wt: string) =>
    trustWorktree(wt, { configPath: path, lockPath: join(home, "claude.lock"), clock });
  return { home, path, clock, trust };
}
const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));

test("a config with no projects key gains one entry and keeps every other key", async () => {
  const w = world(JSON.stringify(OTHER_KEYS));
  expect((await w.trust("/wt")).ok).toBe(true);
  expect(read(w.path)).toEqual({
    ...OTHER_KEYS,
    projects: { "/wt": { hasTrustDialogAccepted: true } },
  });
});

test.each([
  ["an array", "[1,2]"],
  ["a string projects", '{"projects":"x","theme":"dark"}'],
  ["a null projects", '{"projects":null,"theme":"dark"}'],
])("%s is refused and the file is unchanged", async (_n, text) => {
  const w = world(text);
  expect((await w.trust("/wt")).ok).toBe(false);
  expect(readFileSync(w.path, "utf8")).toBe(text);
});

test("runner prepare trusts the worktree for a config with no projects", async () => {
  const w = world(JSON.stringify(OTHER_KEYS));
  const wt = join(w.home, "wt");
  mkdirSync(wt);
  const runner = createClaudeRunner({
    clock: w.clock,
    logger: new MemoryLogger(w.clock),
    lockDir: join(w.home, "locks"),
    model: "claude-opus-5-5",
    env: { HOME: w.home, XDG_RUNTIME_DIR: "/run/user/1000" },
    newId: () => "5d0e8f3a-1b2c-4d5e-8f90-a1b2c3d4e5f6",
    sandbox: { passed: false },
    exec: async (req) =>
      ok({
        pid: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: req.cmd === "claude" ? "1.0.0\n" : "active\n",
        stderr: "",
        truncated: false,
        durationMs: 0,
      }),
  });
  const spec: SessionSpec = {
    target: { role: "engineer", card: LinearId.parse("A-1") },
    cwd: wt,
    rolePromptFile: join(w.home, "role.md"),
    firstMessage: "go",
    env: { HOME: w.home, PATH: "/usr/bin", XDG_RUNTIME_DIR: "/run/user/1000" },
    tools: { mcpServers: {}, allowedTools: [] },
  };
  const res = await runner.start(spec);
  expect(res.ok ? "ok" : res.error.kind).toBe("ok");
  expect(read(w.path).projects?.[wt]?.hasTrustDialogAccepted).toBe(true);
});

const runnerOs: InitRunner["os"] = "linux";

function initWorld(config: string) {
  const w = world(config);
  mkdirSync(join(w.home, ".devd"), { recursive: true });
  writeFileSync(join(w.home, ".devd", "config.json"), "{}");
  const repo = join(w.home, "repo");
  mkdirSync(repo);
  let out = "";
  let err = "";
  const deps = {
    ...depsFor(
      { home: w.home, clock: w.clock, env: { PATH: "/opt/bin", USER: "t" } },
      (t) => (out += t),
      (t) => (err += t),
    ),
    cwd: repo,
    which: () => "/opt/bin/devd",
    probe: fakeProbe(),
    exec: async () =>
      ok({
        pid: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        truncated: false,
        durationMs: 1,
      }),
    initLingerIo: { isTTY: () => false, confirm: async () => false },
    initRunner: {
      os: runnerOs,
      has: () => true,
      claudeLoggedIn: async () => true,
      run: async () => ({ code: 0, stdout: '{"permissions":{"push":true}}' }),
    },
    initKeyIo: { prompt: async () => "", read: async () => null },
    initLinearIo: {
      ask: async () => "",
      api: () => {
        throw new Error("no Linear call in this test");
      },
    },
  };
  return { ...w, repo, deps, out: () => out, err: () => err };
}

test("init stops with exit 1 and the Claude step when trust fails", async () => {
  const w = initWorld("[1]");
  expect(await initCommand([], w.deps)).toBe(1);
  expect(w.err()).toContain(w.path);
  expect(w.err()).toContain("run `claude` once in the repo directory and accept the trust prompt");
  expect(readFileSync(w.path, "utf8")).toBe("[1]");
});

test("init trusts the repo path for a config with no projects and prints no Claude step", async () => {
  const w = initWorld(JSON.stringify(OTHER_KEYS));
  expect(await initCommand([], w.deps)).toBe(0);
  expect(w.err()).not.toContain("trust prompt");
  expect(read(w.path).projects?.[w.repo]?.hasTrustDialogAccepted).toBe(true);
});
