import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { prepareCodexGit } from "../../../src/sessions/claude/runner.ts";
import { readCodexStagingRecord } from "../../../src/sessions/codex/staging-record.ts";
import { createMacosRunner } from "../../../src/sessions/macos/runner.ts";
import type { SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv, realDeps } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ident = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
const BRANCH = "lower-workspace_AGX-1466";
const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";

async function fixture() {
  const root = tempDir();
  const env = childEnv(root);
  const git = async (cwd: string, ...args: string[]) => {
    const output = await exec({
      cmd: args[0] === "WRAP" ? join(root, "locks", `codex-git-${ID}`, "git") : "git",
      args: args[0] === "WRAP" ? args.slice(1) : args,
      cwd,
      env:
        args[0] === "WRAP"
          ? { ...env, PATH: `${join(root, "locks", `codex-git-${ID}`)}:${env.PATH}` }
          : env,
      // hygiene-allow real-deadline: the bound only guards a real Git subprocess.
      timeoutMs: 10_000,
      purpose: "macos sandbox git fixture",
    });
    if (output.exitCode !== 0) throw new Error(output.stderr);
    return output.stdout.trim();
  };
  const source = join(root, "source");
  await git(root, "init", "-b", "main", source);
  writeFileSync(join(source, "file"), "old\n");
  await git(source, "add", "--", "file");
  await git(source, ...ident, "commit", "-m", "Initial file");
  mkdirSync(join(source, ".devd"));
  writeFileSync(join(source, ".devd", "config.json"), "{}");
  const worktree = join(root, "worktree");
  await git(source, "worktree", "add", "-b", BRANCH, worktree);
  return { root, env, git, source, worktree, lockDir: join(root, "locks"), deps: realDeps(env) };
}

test("a commit through the wrapper lands in the private folder only", async () => {
  const f = await fixture();
  const old = await f.git(f.worktree, "rev-parse", BRANCH);
  const prepared = await prepareCodexGit(f.lockDir, ID, f.worktree, f.env, f.deps);
  expect(prepared.ok).toBe(true);
  if (!prepared.ok) return;

  const record = await readCodexStagingRecord(f.lockDir, ID, f.worktree);
  expect(record).toEqual({
    ok: true,
    value: expect.objectContaining({ branch: BRANCH, directory: prepared.value.directory }),
  });

  writeFileSync(join(f.worktree, "file"), "new\n");
  await f.git(f.worktree, "WRAP", "add", "--", "file");
  await f.git(f.worktree, "WRAP", ...ident, "commit", "-m", "Update file");

  const inPrivate = await f.git(
    f.worktree,
    "--git-dir",
    prepared.value.directory,
    "rev-parse",
    BRANCH,
  );
  expect(inPrivate).not.toBe(old);
  expect(await f.git(f.source, "rev-parse", BRANCH)).toBe(old);
});

test("a start and a resume share one private folder, prepared once", async () => {
  const f = await fixture();
  const bin = tempDir();
  writeFileSync(join(bin, "srt"), "#!/bin/sh\n");
  chmodSync(join(bin, "srt"), 0o755);
  const clock = new FakeClock(0);
  const launches: string[] = [];
  const runner = createMacosRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir: f.lockDir,
    model: "m",
    env: { HOME: f.root },
    engineerSandbox: { allowedHosts: [] },
    // The Git children run with real deadlines; only tmux and the startup wait are fake.
    // The publish step has its own tests; the fake srt here cannot run git.
    reconcile: async () => ok("equal"),
    headHoldsSubmodule: async () => ok(false),
    prepareGit: (lock, sessionId, worktree, gitEnv) =>
      prepareCodexGit(lock, sessionId, worktree, gitEnv, f.deps),
    exec: async (req) => {
      if (req.args?.includes("new-session")) launches.push(req.args.join(" "));
      if (req.cmd === "ps") return ok({ ...EMPTY, exitCode: 0 });
      if (req.args?.[2] === "display-message")
        return ok({ ...EMPTY, exitCode: 1, stderr: "no server running on /s" });
      return ok({ ...EMPTY, exitCode: 0 });
    },
  });
  const spec: SessionSpec = {
    target: { role: "engineer", card: LinearId.parse("A-1") },
    cwd: f.worktree,
    rolePromptFile: "/home/u/.devd/roles/engineer.md",
    firstMessage: "Start.",
    sessionId: ID,
    env: { HOME: f.root, PATH: `${bin}:${f.env.PATH}` },
    tools: { mcpServers: {}, allowedTools: [] },
  };
  const ref: SessionRef = {
    sessionId: ID,
    name: "eng:A-1",
    runtime: "claude",
    handle: `devd-${ID}`,
  };
  expect((await runner.start(spec)).ok).toBe(true);
  expect((await runner.resume(ref, spec)).ok).toBe(true);
  const directory = join(f.lockDir, `codex-private-${ID}`);
  expect(existsSync(directory)).toBe(true);
  expect(launches).toHaveLength(2);
  for (const l of launches) expect(l).toContain(directory);
  expect(readdirSync(f.lockDir).filter((n) => n.startsWith("codex-private-"))).toEqual([
    `codex-private-${ID}`,
  ]);
});

const EMPTY = {
  pid: 1,
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout: "",
  stderr: "",
  truncated: false,
  durationMs: 1,
};
