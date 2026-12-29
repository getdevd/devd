import { describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import type { trustWorktree } from "../../../src/sessions/claude/trust.ts";
import type { SessionSpec } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "5d0e8f3a-1b2c-4d5e-8f90-a1b2c3d4e5f6";
const REF = { sessionId: ID, name: "x", runtime: "claude", handle: "u" };
const OTHER = { allowedTools: ["Bash"], hasTrustDialogAccepted: false };

function out(stdout = ""): RunOutput {
  return {
    pid: 1,
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout,
    stderr: "",
    truncated: false,
    durationMs: 0,
  };
}

/** A runner on a fake exec and a scratch Claude config in a scratch HOME. */
function setup(config: string | null, trust?: typeof trustWorktree) {
  const home = tempDir();
  mkdirSync(join(home, ".claude"));
  const path = join(home, ".claude.json");
  if (config !== null) writeFileSync(path, config);
  const clock = new FakeClock(1_000);
  const requests: string[] = [];
  const runner = createClaudeRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir: join(home, "locks"),
    model: "claude-opus-5-5",
    env: { HOME: home, XDG_RUNTIME_DIR: "/run/user/1000" },
    newId: () => ID,
    sandbox: { passed: false },
    ...(trust === undefined ? {} : { trust }),
    exec: async (req) => {
      requests.push(req.cmd);
      return ok(out(req.cmd === "claude" ? "1.0.0\n" : "active\n"));
    },
  });
  const worktree = join(home, "wt");
  const spec: SessionSpec = {
    target: { role: "engineer", card: LinearId.parse("A-1") },
    cwd: worktree,
    rolePromptFile: join(home, "role.md"),
    firstMessage: "go",
    env: { HOME: home, PATH: "/usr/bin", XDG_RUNTIME_DIR: "/run/user/1000" },
    tools: { mcpServers: {}, allowedTools: [] },
  };
  return { path, runner, worktree, spec, requests };
}

const BEFORE = { theme: "dark", numStartups: 7, projects: { "/other": OTHER } };
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

describe("worktree trust is pre-accepted through one helper", () => {
  test.each([
    ["spawn", (s: ReturnType<typeof setup>) => s.runner.start(s.spec)],
    ["resume", (s: ReturnType<typeof setup>) => s.runner.resume(REF, s.spec)],
  ])("%s marks only the worktree and leaves every other key as it was", async (_n, act) => {
    const s = setup(JSON.stringify(BEFORE));
    const res = await act(s);
    expect(res.ok).toBe(true);
    expect(read(s.path)).toEqual({
      ...BEFORE,
      projects: { "/other": OTHER, [s.worktree]: { hasTrustDialogAccepted: true } },
    });
  });
});

describe("the canonical worktree path and the one helper", () => {
  test("a worktree given by a symlink is trusted under its resolved path", async () => {
    const s = setup(JSON.stringify(BEFORE));
    mkdirSync(s.worktree);
    const alias = join(s.worktree, "..", "alias");
    symlinkSync(s.worktree, alias);
    const res = await s.runner.start({ ...s.spec, cwd: alias });
    expect(res.ok).toBe(true);
    // The key is the real directory: it ends in wt, holds no alias and is not a link.
    const keys = Object.keys(read(s.path).projects).filter((k) => k !== "/other");
    expect(keys).toHaveLength(1);
    const key = keys[0] ?? "";
    expect(key.endsWith("/wt")).toBe(true);
    expect(key).not.toContain("alias");
    expect(lstatSync(key).isSymbolicLink()).toBe(false);
    expect(statSync(key).ino).toBe(statSync(s.worktree).ino);
  });

  test("start and resume both call the same trust helper once, for the same path", async () => {
    const calls: string[] = [];
    const s = setup(JSON.stringify(BEFORE), async (path) => {
      calls.push(path);
      return ok(undefined);
    });
    expect((await s.runner.start(s.spec)).ok).toBe(true);
    expect((await s.runner.resume(REF, s.spec)).ok).toBe(true);
    expect(calls).toEqual([s.worktree, s.worktree]);
  });
});

/** A second clone with a linked worktree, as `git worktree add` lays it out. */
function cloneWithWorktree(s: ReturnType<typeof setup>) {
  const root = join(s.worktree, "..", "clone2");
  const wt = join(root, ".devd", "worktrees", "A-1");
  const admin = join(root, ".git", "worktrees", "A-1");
  mkdirSync(admin, { recursive: true });
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, ".git"), `gitdir: ${admin}\n`);
  writeFileSync(join(admin, "commondir"), "../..\n");
  return { root, wt };
}

describe("the clone root of the worktree is trusted too", () => {
  test("a start trusts both the worktree and its clone root", async () => {
    const s = setup(JSON.stringify(BEFORE));
    const { root, wt } = cloneWithWorktree(s);
    expect((await s.runner.start({ ...s.spec, cwd: wt })).ok).toBe(true);
    const projects = read(s.path).projects;
    expect(projects[wt]).toEqual({ hasTrustDialogAccepted: true });
    expect(projects[root]).toEqual({ hasTrustDialogAccepted: true });
    expect(projects["/other"]).toEqual(OTHER);
  });

  test("a resume sets a false clone root to true", async () => {
    const s = setup("{}");
    const { root, wt } = cloneWithWorktree(s);
    writeFileSync(
      s.path,
      JSON.stringify({
        projects: {
          [root]: { hasTrustDialogAccepted: false },
          [wt]: { hasTrustDialogAccepted: true },
        },
      }),
    );
    expect((await s.runner.resume(REF, { ...s.spec, cwd: wt })).ok).toBe(true);
    expect(read(s.path).projects[root].hasTrustDialogAccepted).toBe(true);
    expect(read(s.path).projects[wt].hasTrustDialogAccepted).toBe(true);
  });

  test("a cwd outside git trusts only itself, and a root failure is trust-failed", async () => {
    const calls: string[] = [];
    const plain = setup(JSON.stringify(BEFORE), async (path) => {
      calls.push(path);
      return ok(undefined);
    });
    mkdirSync(plain.worktree);
    expect((await plain.runner.start(plain.spec)).ok).toBe(true);
    expect(calls).toEqual([plain.worktree]);

    const seen: string[] = [];
    let root = "";
    const failing = setup(JSON.stringify(BEFORE), async (p) => {
      seen.push(p);
      return p === root ? err("disk full") : ok(undefined);
    });
    const made = cloneWithWorktree(failing);
    root = made.root;
    const wt = made.wt;
    const res = await failing.runner.start({ ...failing.spec, cwd: wt });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("trust-failed");
    expect(seen).toEqual([root]);
  });
});
