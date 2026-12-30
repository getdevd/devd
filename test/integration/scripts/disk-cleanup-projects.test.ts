/**
 * scripts/disk-cleanup.sh reads the open cards of every configured project, sets a PATH that
 * holds /usr/local/bin, and tells the EM once when a card read fails. A fake devd records
 * its arguments and its PATH.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, tool, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Each test builds git fixtures and runs the script; under host load that exceeds bun's 5 s default.
const TEST_TIMEOUT_MS = 60_000;

const ME = process.getuid?.() ?? 0;
const SCRIPT = join(REPO_ROOT, "scripts/disk-cleanup.sh");

function rig(projects: string[], failing: string[]) {
  const root = tempDir();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const state = join(root, "state");
  for (const d of [join(home, ".devd"), bin, state, join(root, "proc")]) {
    mkdirSync(d, { recursive: true });
  }
  // A root service keeps the fake process table non-empty.
  mkdirSync(join(root, "proc/50"));
  writeFileSync(
    join(root, "proc/50/status"),
    `Name:\tsvc\nState:\tS (sleeping)\nUid:\t${ME + 1}\t${ME + 1}\n`,
  );
  writeFileSync(join(root, "proc/50/cmdline"), "/usr/sbin/svc\0");
  writeFileSync(
    join(home, ".devd/config.json"),
    JSON.stringify({
      projects: Object.fromEntries(projects.map((p) => [p, { repo: join(home, "proj") }])),
    }),
  );
  writeFileSync(
    join(bin, "devd"),
    `#!/bin/sh
echo "$PATH" >>"${state}/paths"
if [ "$1 $2 $3" = "card list --json" ] && [ "$4" = --project ]; then
  case "$5" in
    ${failing.map((p) => `${p}) exit 1 ;;`).join("\n    ")}
    *) echo "[{\\"id\\":\\"$(echo "$5" | tr a-z A-Z)-1\\"}]"; exit 0 ;;
  esac
fi
if [ "$1" = tell ]; then echo "$*" >>"${state}/tells"; exit 0; fi
exit 2
`,
    { mode: 0o755 },
  );
  // No test touches the docker of the machine: the stub says the daemon is stopped.
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2
exit 1
`,
    { mode: 0o755 },
  );
  const run = async () => {
    const res = await exec({
      cmd: "bash",
      args: [SCRIPT, "--apply"],
      purpose: "test: run the disk cleanup",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      timeoutMs: 10_000,
      env: childEnv(home, {
        HOME: home,
        PATH: withPath(bin),
        DEVD_CLEANUP_PROC: join(root, "proc"),
        DEVD_CLEANUP_TMPROOT: join(root, "tmproot"),
        DEVD_CLEANUP_FREE_BYTES: String(10 ** 15),
      }),
    });
    return `${res.stdout}\n${res.stderr}`;
  };
  const lines = (f: string) =>
    existsSync(join(state, f))
      ? readFileSync(join(state, f), "utf8")
          .split("\n")
          .filter((l) => l !== "")
      : [];
  return { run, lines, home };
}

const git = (cwd: string, ...args: string[]) =>
  exec({
    cmd: tool("git"),
    args: ["-C", cwd, ...args],
    purpose: "test: build a repository fixture",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 5_000,
    env: childEnv(cwd, {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    }),
  });

/** Runs the script on a repository with one worktree per name; returns which worktrees remain. */
async function scenario(projects: string[], failing: string[], names: string[]) {
  const r = rig(projects, failing);
  const repo = join(r.home, "proj");
  mkdirSync(repo, { recursive: true });
  await git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "init");
  const wt = (n: string) => join(repo, ".devd/worktrees", n);
  for (const n of names) await git(repo, "worktree", "add", "-q", "-b", `devd/${n}`, wt(n));
  // Older than the three-day age rule: only the card list decides.
  const old = new Date(Date.UTC(2020, 0, 1));
  for (const n of names) utimesSync(wt(n), old, old);
  const out = await r.run();
  const kept = names.filter((n) => existsSync(wt(n)));
  return {
    out,
    kept,
    tells: r.lines("tells").filter((l) => l.includes("open cards")),
    paths: r.lines("paths"),
  };
}

describe("scripts/disk-cleanup.sh card reads per project", () => {
  test(
    "two projects: the open ids of both are read and only the Done card's worktree goes",
    async () => {
      const r = await scenario(["alpha", "beta"], [], ["ALPHA-1", "BETA-1", "GAMMA-9"]);
      expect(r.kept).toEqual(["ALPHA-1", "BETA-1"]);
      expect(r.out).not.toContain("card read failed");
      expect(r.tells).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a failed read warns, tells the EM once with the project names, and keeps every card worktree",
    async () => {
      const r = await scenario(
        ["alpha", "beta", "gamma"],
        ["beta", "gamma"],
        ["ALPHA-1", "GAMMA-9"],
      );
      expect(r.out).toContain("card read failed for: beta, gamma");
      expect(r.tells).toHaveLength(1);
      expect(r.tells[0]).toContain("beta, gamma");
      expect(r.kept).toEqual(["ALPHA-1", "GAMMA-9"]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "devd runs with a PATH that holds /usr/local/bin",
    async () => {
      const r = await scenario(["alpha"], [], []);
      expect(r.paths[0]?.split(":")).toContain("/usr/local/bin");
    },
    TEST_TIMEOUT_MS,
  );
});
