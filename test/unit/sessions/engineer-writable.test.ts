/** `engineer_writable`: extra write paths of one project's Engineer, and the paths config refuses. */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { engineerWritablePaths, loadConfig } from "../../../src/core/config.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** A user home with a devd home, one repo and a config whose project p1 lists `writable`. */
function setup(list: (layout: { user: string; repo: string }) => string[] = () => []) {
  const user = tempDir();
  const home = join(user, ".devd");
  const repo = join(user, "repo");
  const worktree = join(repo, ".devd", "worktrees", "A-1");
  mkdirSync(home, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  const path = join(home, "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      projects: {
        p1: { repo, engineer_writable: list({ user, repo }) },
        p2: { repo: join(user, "other") },
      },
    }),
  );
  return { user, home, repo, worktree, config: loadConfig(path) };
}

/** Runs the real `devd hook pre-edit` for the session; when it allows, the write is made. */
async function tryWrite(
  s: ReturnType<typeof setup>,
  role: string,
  project: string,
  target: string,
): Promise<boolean> {
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: {
      HOME: s.user,
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "s1",
      DEVD_ROLE: role,
      DEVD_PROJECT: project,
      DEVD_WORKTREE: s.worktree,
    },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: fakeFactory({}).factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("no session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("no ship");
    },
    readStdin: async () =>
      JSON.stringify({
        session_id: "x",
        cwd: s.worktree,
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: { file_path: target, content: "x" },
      }),
  };
  const allowed = (await main(["hook", "pre-edit"], deps)) === 0;
  if (allowed) writeFileSync(target, "x");
  return allowed;
}

describe("a path in engineer_writable", () => {
  test("is writable by the Engineer of its project and by no other session", async () => {
    const approvals = tempDir();
    const outside = tempDir();
    const s = setup(() => [approvals]);
    const listed = join(approvals, "batch-b.json");
    expect(await tryWrite(s, "engineer", "p1", listed)).toBe(true);
    expect(existsSync(listed)).toBe(true);
    const other = join(outside, "x.json");
    expect(await tryWrite(s, "engineer", "p1", other)).toBe(false);
    expect(existsSync(other)).toBe(false);
    const others: [string, string][] = [
      ["tl", "p1"],
      ["verifier", "p1"],
      ["engineer", "p2"],
    ];
    for (const [role, project] of others) {
      const target = join(approvals, `${role}-${project}.json`);
      expect(await tryWrite(s, role, project, target)).toBe(false);
      expect(existsSync(target)).toBe(false);
    }
  });

  test("has no effect by default", () => {
    const s = setup();
    if (!s.config.ok) throw new Error("config");
    expect(engineerWritablePaths(s.config.value, "engineer", "p1")).toEqual([]);
  });
});

test("another project's worktrees root and the real ~/.ssh are refused with a devd home elsewhere", () => {
  const other = tempDir();
  const home = tempDir();
  const bad = [join(other, ".devd", "worktrees", "B-1"), join(homedir(), ".ssh", "id_ed25519")];
  for (const path of bad) {
    const file = join(home, "config.json");
    writeFileSync(
      file,
      JSON.stringify({
        projects: {
          p1: { repo: join(home, "r1"), engineer_writable: [path] },
          p2: { repo: other },
        },
      }),
    );
    const loaded = loadConfig(file);
    expect(loaded.ok).toBe(false);
    if (!loaded.ok && loaded.error.kind === "invalid")
      expect(JSON.stringify(loaded.error.problems)).toContain(path);
  }
});

describe("a listed path around a guarded place is refused at config load", () => {
  const cases: [string, (s: { user: string; repo: string }) => string][] = [
    ["the parent of the devd home", (s) => s.user],
    ["the devd home", (s) => join(s.user, ".devd")],
    ["a path under the devd home", (s) => join(s.user, ".devd", "x", "y")],
    ["the parent of the worktrees root", (s) => join(s.repo, ".devd")],
    ["the worktrees root", (s) => join(s.repo, ".devd", "worktrees")],
    ["a path under the worktrees root", (s) => join(s.repo, ".devd", "worktrees", "A-2")],
    ["the parent of ~/.ssh", (s) => s.user],
    ["~/.ssh", (s) => join(s.user, ".ssh")],
    ["~/.ssh/authorized_keys", (s) => join(s.user, ".ssh", "authorized_keys")],
  ];
  for (const [label, make] of cases) {
    test(label, () => {
      const bad: string[] = [];
      const s = setup((layout) => {
        bad.push(make(layout));
        return bad;
      });
      expect(s.config.ok).toBe(false);
      if (!s.config.ok && s.config.error.kind === "invalid")
        expect(JSON.stringify(s.config.error.problems)).toContain(bad[0] ?? "");
    });
  }
});
