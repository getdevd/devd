/**
 * A worker home for the tests of scripts/disk-cleanup.sh: a primary clone with a bare origin,
 * marked worktrees, a fake /proc, a fake devd that records tells, and a runner.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import { Store } from "../../src/core/store.ts";
import { exec, REPO_ROOT } from "./cli.ts";
import { childEnv, tool, withPath } from "./env.ts";
import { tempDir } from "./tmp.ts";

export const NOW = 2_000_000_000;
export const DAY = 86_400;
export const ME = process.getuid?.() ?? 0;
const SCRIPT = join(REPO_ROOT, "scripts/disk-cleanup.sh");

/** Runs git in `cwd`; `at` sets the author and committer time (epoch seconds). */
export async function git(cwd: string, args: string[], at?: number): Promise<string> {
  const when =
    at === undefined ? {} : { GIT_AUTHOR_DATE: `@${at} +0000`, GIT_COMMITTER_DATE: `@${at} +0000` };
  const res = await exec({
    cmd: tool("git"),
    args: ["-C", cwd, ...args],
    purpose: "test: build a repository fixture",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 20_000,
    env: childEnv(cwd, {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
      ...when,
    }),
  });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}

export type Rig = Awaited<ReturnType<typeof makeRig>>;

/**
 * `worker: true` writes a config that names `hq`, with the project repo configured. `repo` is
 * the primary clone `~/proj`; its origin is a bare repository whose main holds one commit.
 */
export async function makeRig(
  opts: { worker?: boolean; open?: string[] | null; landed?: [string, number][] | null } = {},
) {
  const root = tempDir();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const state = join(root, "state");
  const proc = join(root, "proc");
  for (const d of [join(home, ".devd"), bin, state, proc]) mkdirSync(d, { recursive: true });
  const worker = opts.worker ?? true;
  const repo = join(home, "proj");
  const origin = join(root, "origin.git");
  writeFileSync(
    join(home, ".devd/config.json"),
    JSON.stringify({
      ...(worker ? { hq: { host: "h", user: "u", key: "/k" } } : {}),
      projects: { alpha: { repo } },
    }),
  );
  writeFileSync(
    join(bin, "devd"),
    `#!/bin/sh
if [ "$1" = card ]; then echo "[]"; exit 0; fi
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
  await git(root, ["init", "-q", "--bare", "-b", "main", origin]);
  await git(root, ["clone", "-q", origin, repo]);
  writeFileSync(join(repo, "a.txt"), "a\n");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-q", "-m", "init"], NOW - 100_000);
  await git(repo, ["push", "-q", "origin", "HEAD:main"]);
  await git(repo, ["fetch", "-q", "origin"]);
  await git(repo, ["branch", "-q", "--set-upstream-to=origin/main", "main"]);

  const open = opts.open === undefined ? [] : opts.open;
  const openFile = join(home, ".devd/open-cards.txt");
  if (open !== null && worker) writeFileSync(openFile, open.map((i) => `${i}\n`).join(""));
  const landedFile = join(home, ".devd/landed-cards.txt");
  const writeLanded = (rows: [string, number][], ageSeconds = 0) => {
    writeFileSync(landedFile, rows.map(([c, t]) => `${c} ${t}\n`).join(""));
    utimesSync(landedFile, NOW - ageSeconds, NOW - ageSeconds);
  };
  if (opts.landed !== undefined && opts.landed !== null && worker) writeLanded(opts.landed);
  if (open !== null && worker) utimesSync(openFile, NOW, NOW);

  const wt = (name: string) => join(repo, ".devd/worktrees", name);
  /** Writes the devd-origin mark in the git admin folder of a worktree. */
  const mark = async (path: string, owner: string) => {
    const admin = await git(path, ["rev-parse", "--absolute-git-dir"]);
    writeFileSync(join(admin, "devd-origin"), `owner=${owner}\n`);
  };
  /**
   * A worktree on branch `devd/<card>` with one commit that the origin never gets (a squash lands
   * as another commit). `at` is the commit time. Marked with `owner` unless it is null.
   */
  const squashed = async (name: string, owner: string | null, at: number, path = wt(name)) => {
    await git(repo, ["worktree", "add", "-q", "-b", `devd/${name}`, path, "main"]);
    writeFileSync(join(path, `${name}.txt`), `${name}\n`);
    await git(path, ["add", "."]);
    await git(path, ["commit", "-q", "-m", `work ${name}`], at);
    if (owner !== null) await mark(path, owner);
    return path;
  };
  const fakeProc = (
    pid: number,
    fields: { cwd?: string; exe?: string; environ?: string; cmdline?: string },
  ) => {
    const d = join(proc, String(pid));
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "status"), `Name:\tp\nState:\tS (sleeping)\nUid:\t${ME}\t${ME}\n`);
    writeFileSync(join(d, "cmdline"), fields.cmdline ?? "p\0");
    if (fields.environ !== undefined) writeFileSync(join(d, "environ"), fields.environ);
    symlinkSync(fields.cwd ?? "/", join(d, "cwd"));
    if (fields.exe !== undefined) symlinkSync(fields.exe, join(d, "exe"));
    return d;
  };
  // The process table is never empty: one service of another user, as on a real machine.
  mkdirSync(join(proc, "50"), { recursive: true });
  writeFileSync(
    join(proc, "50/status"),
    `Name:\tsvc\nState:\tS (sleeping)\nUid:\t${ME + 1}\t${ME + 1}\n`,
  );
  writeFileSync(join(proc, "50/cmdline"), "/usr/sbin/svc\0");

  const run = async (env: Record<string, string> = {}, extraBin?: string) => {
    const res = await exec({
      cmd: "bash",
      args: [SCRIPT, "--apply"],
      purpose: "test: run the disk cleanup",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      timeoutMs: 60_000,
      env: childEnv(home, {
        HOME: home,
        DEVD_CLEANUP_NOW: String(NOW),
        PATH: withPath(extraBin === undefined ? bin : `${extraBin}:${bin}`),
        DEVD_CLEANUP_PROC: proc,
        DEVD_CLEANUP_TMPROOT: join(root, "tmproot"),
        DEVD_CLEANUP_FREE_BYTES: String(10 ** 15),
        DEVD_CLEANUP_SCOPE: "machine",
        ...env,
      }),
    });
    return { code: res.exitCode, out: `${res.stdout}\n${res.stderr}` };
  };
  const log = () =>
    existsSync(join(home, ".devd/disk-cleanup.log"))
      ? readFileSync(join(home, ".devd/disk-cleanup.log"), "utf8")
      : "";
  const tells = () =>
    existsSync(join(state, "tells"))
      ? readFileSync(join(state, "tells"), "utf8").split("\n").filter(Boolean)
      : [];
  /** The log line of a decision about `path`, or "". */
  const decision = (path: string) =>
    log()
      .split("\n")
      .find(
        (l) => l.includes(`path=${path.replace(/ /g, "\\ ")} `) || l.includes(`path=${path}`),
      ) ?? "";
  return {
    root,
    home,
    bin,
    state,
    proc,
    repo,
    origin,
    wt,
    mark,
    squashed,
    fakeProc,
    run,
    log,
    tells,
    decision,
    writeLanded,
    landedFile,
    openFile,
  };
}

/** Builds `<home>/.devd/devd.db` with `Store`: settled card.landed events (at in ms) and session rows. */
export function makeStore(
  home: string,
  landed: [string, number][],
  sessions: { card: string; cwd: string; status: "running" | "gone"; project?: string }[] = [],
): string {
  const path = join(home, ".devd/devd.db");
  const clock = new FakeClock(0);
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  for (const [card, secondsAt] of landed) {
    clock.advance(secondsAt * 1000 - clock.now());
    store.appendEvent("card.landed", { card });
    // A landing that no verdict settled keeps its worktree; these cards are settled.
    store.appendEvent("card.done", { card });
  }
  for (const [i, s] of sessions.entries())
    store.insertSession({
      session_id: `s-${i}`,
      name: `eng:${s.card}`,
      role: "engineer",
      card_id: s.card,
      project: s.project ?? "alpha",
      machine: "hq",
      runtime: "fake",
      handle: `h${i}`,
      cwd: s.cwd,
      status: s.status,
      started_at: 1_000,
    });
  store.close();
  return path;
}
