/**
 * On a worker, scripts/disk-cleanup.sh reads the open card ids from the file HQ writes. A fresh
 * file decides; a missing or old file means "not read": every card worktree stays and the EM
 * is told once. A fake devd fails `card list` as a worker does.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, tool, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Each test builds git fixtures and runs the script; under host load that exceeds bun's 5 s default.
const TEST_TIMEOUT_MS = 60_000;

const NOW = 2_000_000_000;
const ME = process.getuid?.() ?? 0;
const SCRIPT = join(REPO_ROOT, "scripts/disk-cleanup.sh");
const GIT_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

async function git(cwd: string, ...args: string[]) {
  await exec({
    cmd: tool("git"),
    args: ["-C", cwd, ...args],
    purpose: "test: build a repository fixture",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 5_000,
    env: childEnv(cwd, GIT_ENV),
  });
}

/** A worker home: config with `hq`, a devd that refuses `card list` and records tells, two worktrees. */
async function rig(file: { ids: string[]; ageSeconds: number } | null) {
  const root = tempDir();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const state = join(root, "state");
  for (const d of [join(home, ".devd"), bin, state, join(root, "proc")]) {
    mkdirSync(d, { recursive: true });
  }
  mkdirSync(join(root, "proc/50"));
  writeFileSync(
    join(root, "proc/50/status"),
    `Name:\tsvc\nState:\tS (sleeping)\nUid:\t${ME + 1}\t${ME + 1}\n`,
  );
  writeFileSync(join(root, "proc/50/cmdline"), "/usr/sbin/svc\0");
  writeFileSync(
    join(home, ".devd/config.json"),
    JSON.stringify({
      hq: { host: "h", user: "u", key: "/k" },
      projects: { alpha: { repo: join(home, "proj") } },
    }),
  );
  writeFileSync(
    join(bin, "devd"),
    `#!/bin/sh
if [ "$1" = card ]; then echo "workers have no tracker key; this goes through HQ" >&2; exit 2; fi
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
  const now = NOW;
  const openFile = join(home, ".devd/open-cards.txt");
  if (file !== null) {
    writeFileSync(openFile, file.ids.map((i) => `${i}\n`).join(""));
    utimesSync(openFile, now - file.ageSeconds, now - file.ageSeconds);
  }
  const repo = join(home, "proj");
  mkdirSync(repo, { recursive: true });
  await git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "init");
  const wt = (n: string) => join(repo, ".devd/worktrees", n);
  const old = new Date(Date.UTC(2020, 0, 1));
  for (const n of ["MOX-1", "MOX-9"]) {
    await git(repo, "worktree", "add", "-q", "-b", `devd/${n}`, wt(n));
    utimesSync(wt(n), old, old);
  }
  const res = await exec({
    cmd: "bash",
    args: [SCRIPT, "--apply"],
    purpose: "test: run the disk cleanup on a worker layout",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 10_000,
    env: childEnv(home, {
      HOME: home,
      DEVD_CLEANUP_NOW: String(NOW),
      PATH: withPath(bin),
      DEVD_CLEANUP_PROC: join(root, "proc"),
      DEVD_CLEANUP_TMPROOT: join(root, "tmproot"),
      DEVD_CLEANUP_FREE_BYTES: String(10 ** 15),
    }),
  });
  const tells = existsSync(join(state, "tells"))
    ? readFileSync(join(state, "tells"), "utf8")
        .split("\n")
        .filter((l) => l.includes("open cards"))
    : [];
  return {
    out: `${res.stdout}\n${res.stderr}`,
    open: existsSync(wt("MOX-1")),
    done: existsSync(wt("MOX-9")),
    tells,
  };
}

describe("scripts/disk-cleanup.sh on a worker", () => {
  test(
    "a fresh file removes the Done card's worktree and keeps the open one",
    async () => {
      const r = await rig({ ids: ["MOX-1"], ageSeconds: 60 });
      expect(r.open).toBe(true);
      expect(r.done).toBe(false);
      expect(r.out).not.toContain("no tracker key");
      expect(r.tells).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a missing file keeps every card worktree and tells the EM once",
    async () => {
      const r = await rig(null);
      expect([r.open, r.done]).toEqual([true, true]);
      expect(r.tells).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a file older than 15 minutes keeps every card worktree and tells the EM once",
    async () => {
      const r = await rig({ ids: ["MOX-1"], ageSeconds: 16 * 60 });
      expect([r.open, r.done]).toEqual([true, true]);
      expect(r.tells).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("the command that HQ runs to publish the open card file", () => {
  test(
    "a write cut off leaves the old file whole; a full write replaces it",
    async () => {
      const mod = await import("../../../src/tick/open-cards.ts").catch(() => null);
      expect(mod?.PUBLISH_OPEN_CARDS_COMMAND).toBeDefined();
      const full = [...(mod?.PUBLISH_OPEN_CARDS_COMMAND ?? [])];
      const home = tempDir();
      const file = join(home, ".devd/open-cards.txt");
      mkdirSync(join(home, ".devd"), { recursive: true });
      writeFileSync(file, "OLD-1\n");
      const run = (argv: readonly string[]) =>
        exec({
          cmd: argv[0] ?? "sh",
          args: argv.slice(1),
          purpose: "test: run the publish command",
          // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
          timeoutMs: 5_000,
          env: childEnv(home),
          stdin: "NEW-1\n",
        });
      // `cat` is replaced by `false`: the write fails after the temporary file is opened.
      const cut = [...full];
      cut[2] = (cut[2] ?? "").replace("cat >", "false >");
      expect((await run(cut)).exitCode).not.toBe(0);
      expect(readFileSync(file, "utf8")).toBe("OLD-1\n");
      expect((await run(full)).exitCode).toBe(0);
      expect(readFileSync(file, "utf8")).toBe("NEW-1\n");
      expect(existsSync(`${file}.tmp`)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );
});
