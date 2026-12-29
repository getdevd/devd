/**
 * scripts/disk-cleanup.sh and the sweep of release clones and scratch folders: `<40-hex-sha>-<n>` folders under the deploy
 * folder. The newest three stay; an older one stays while a real process or the worktree of a
 * running card uses it. The folders are temporary; no real HQ folder is touched. The processes
 * are real `sleep` children, read through the real /proc.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { exec, execHeld, type Held, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, tool, withPath } from "../../helpers/env.ts";
import { pollUntil } from "../../helpers/race.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(REPO_ROOT, "scripts/disk-cleanup.sh");
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0) / 1000;
// The sleepers of the concurrent cases end together, after the last case.
// Each run reads /proc once per clone it may remove, which is slow on a busy host.
setDefaultTimeout(30_000);

const sha = (c: string) => c.repeat(40);

const children: Held[] = [];
afterAll(async () => {
  await Promise.all(children.splice(0).map((c) => c.cancel()));
});

/** A deploy folder with `names` as clones; the first is the oldest, each a day newer. */
function rig(names: string[]) {
  // Lasting: the setup file removes `tempDir`s after each test, and the cases run at once.
  const root = lastingTempDir("devd-disk-cleanup-", () => {});
  const home = join(root, "home");
  const bin = join(root, "bin");
  const deploy = join(root, "deploy/devd");
  const coord = join(root, "coordination");
  const pmv = join(root, "pmv-scratch");
  const tmp = join(root, "tmp");
  // The script's own scratch files (`mktemp`) go here, not into the gate's run root: a run killed
  // under load cannot remove its files, and this folder goes with the rig.
  const scratch = join(root, "scratch");
  for (const d of [home, bin, deploy, coord, pmv, tmp, scratch]) mkdirSync(d, { recursive: true });
  // No docker on this machine: the script logs that and goes on to the clones.
  writeFileSync(join(bin, "docker"), '#!/bin/sh\n[ "$1" = ps ]\n', { mode: 0o755 });
  // The open cards, as `devd card list --json` prints them. It refuses any other arguments,
  // so a call in another form fails. Done and Canceled cards are not listed.
  writeFileSync(
    join(bin, "devd"),
    `#!/bin/sh\n[ "$*" = "card list --json --project p1" ] || exit 2\necho '[{"id":"MOX-2","state":"In Progress","title":"b"}]'\n`,
    { mode: 0o755 },
  );
  names.forEach((name, i) => {
    mkdirSync(join(deploy, name, ".git"), { recursive: true });
    writeFileSync(join(deploy, name, "file.txt"), "x".repeat(5000));
    const t = new Date((NOW - (names.length - i) * 86400) * 1000);
    utimesSync(join(deploy, name), t, t);
  });
  const log = join(home, ".devd/disk-cleanup.log");
  return {
    root,
    bin,
    home,
    deploy,
    coord,
    pmv,
    tmp,
    log,
    dir: (name: string) => join(deploy, name),
    run: async (deployOverride = deploy) => {
      const res = await exec({
        cmd: "bash",
        args: [SCRIPT, "--apply"],
        purpose: "test: run the disk cleanup on deploy clones",
        // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
        timeoutMs: 30_000,
        env: childEnv(home, {
          HOME: home,
          TMPDIR: scratch,
          DEVD_CLEANUP_CONFIG: join(REPO_ROOT, "test/fixtures/disk-cleanup-config.json"),
          PATH: withPath(bin),
          DEVD_CLEANUP_NOW: String(NOW),
          DEVD_CLEANUP_FREE_BYTES: String(10 ** 15),
          DEVD_CLEANUP_DEPLOY: deployOverride,
          DEVD_CLEANUP_COORD: coord,
          DEVD_CLEANUP_PMV: pmv,
          DEVD_CLEANUP_TMP: tmp,
        }),
      });
      return { code: res.exitCode ?? -1, out: `${res.stdout}\n${res.stderr}` };
    },
    line: (cat: string) =>
      readFileSync(log, "utf8")
        .split("\n")
        .find((l) => l.includes(`category=${cat} `)) ?? "",
  };
}

const c0 = `${sha("1")}-0`;
const c1 = `${sha("2")}-1`;
const c2 = `${sha("3")}-2`;
const c3 = `${sha("4")}-3`;
const c4 = `${sha("5")}-4`;
const c5 = `${sha("6")}-5`;
const six = [c0, c1, c2, c3, c4, c5];

/**
 * A real `sleep` in `cwd`. With `stdinLink` (a link in `cwd`) it holds the link's target open
 * as its stdin; the link name is the only path on its command line.
 */
async function sleeper(cwd: string, stdinLink?: string): Promise<void> {
  const held = execHeld({
    cmd: "sh",
    // hygiene-allow real-deadline: a process that only lives to be read in /proc; the test cancels it at its end.
    args: ["-c", stdinLink === undefined ? "exec sleep 60" : `exec sleep 60 <${stdinLink}`],
    cwd,
    purpose: "test: a process that uses a deploy clone",
    // hygiene-allow real-deadline: a kill limit; the test cancels the process at its end.
    timeoutMs: 60_000,
  });
  children.push(held);
  // Wait until the shell has become `sleep`, so its directory and files are what the test set.
  const started = await pollUntil(() => {
    const pid = held.pid();
    return (
      pid !== null &&
      existsSync(`/proc/${pid}/cmdline`) &&
      readFileSync(`/proc/${pid}/cmdline`, "utf8").startsWith("sleep")
    );
  }, 5_000);
  if (!started) throw new Error("the test process did not start");
}

describe("scripts/disk-cleanup.sh deploy clones", () => {
  test.concurrent("the newest two of six clones stay; the older four go", async () => {
    const r = rig(six);
    const res = await r.run();
    expect(res.code).toBe(0);
    for (const n of six.slice(0, 4)) expect(existsSync(r.dir(n))).toBe(false);
    for (const n of six.slice(4)) expect(existsSync(r.dir(n))).toBe(true);
  });

  test.concurrent("keeps result evidence and only expires completed managed release payloads", async () => {
    const r = rig(six);
    const old = new Date((NOW - 7 * 24 * 3600) * 1000);
    for (const name of [c0, c1]) {
      const dir = r.dir(name);
      mkdirSync(join(dir, "clone"));
      writeFileSync(join(dir, ".devd-temp"), "owner=deploy\n");
      if (name === c0) writeFileSync(join(dir, "output.txt"), "verified release evidence");
      utimesSync(dir, old, old);
    }
    expect((await r.run()).code).toBe(0);
    expect(existsSync(join(r.dir(c0), "clone"))).toBe(false);
    expect(readFileSync(join(r.dir(c0), "output.txt"), "utf8")).toBe("verified release evidence");
    expect(existsSync(join(r.dir(c1), "clone"))).toBe(true);
    expect((await r.run()).code).toBe(0);
    expect(existsSync(join(r.dir(c0), "output.txt"))).toBe(true);
  });

  test.concurrent("discovers each managed project and keeps two rollback checkouts per project", async () => {
    const r = rig([]);
    const deploy = join(r.home, ".devd", "deploy");
    for (const project of ["p1", "p2"]) {
      for (const [index, name] of [c0, c1, c2, c3].entries()) {
        const dir = join(deploy, project, name);
        mkdirSync(join(dir, "clone"), { recursive: true });
        writeFileSync(join(dir, "output.txt"), "retained");
        if (index !== 0) writeFileSync(join(dir, ".devd-temp"), "owner=deploy\n");
        const old = new Date((NOW - (7 - index) * 86400) * 1000);
        utimesSync(dir, old, old);
      }
    }
    expect((await r.run("")).code).toBe(0);
    for (const project of ["p1", "p2"]) {
      const dir = join(deploy, project);
      expect(existsSync(join(dir, c0, "clone"))).toBe(true);
      expect(existsSync(join(dir, c1, "clone"))).toBe(false);
      expect(existsSync(join(dir, c1, "output.txt"))).toBe(true);
      expect(existsSync(join(dir, c2, "clone"))).toBe(true);
      expect(existsSync(join(dir, c3, "clone"))).toBe(true);
    }
  });

  test.concurrent("a clone younger than 24 hours is kept", async () => {
    const r = rig(six);
    const young = new Date((NOW - 3600) * 1000);
    utimesSync(r.dir(c3), young, young);
    utimesSync(r.dir(c4), young, young);
    utimesSync(r.dir(c5), young, young);
    await r.run();
    expect(existsSync(r.dir(c3))).toBe(true);
    expect(existsSync(r.dir(c2))).toBe(false);
  });

  test.concurrent("an old clone stays while a real process has its cwd under it", async () => {
    const r = rig(six);
    await sleeper(join(r.dir(c0), ".git"));
    await r.run();
    expect(existsSync(r.dir(c0))).toBe(true);
    expect(existsSync(r.dir(c1))).toBe(false);
  });

  test.concurrent("an old clone stays while a real process holds a file of it open, cwd elsewhere", async () => {
    const r = rig(six);
    symlinkSync(join(r.dir(c0), "file.txt"), join(r.root, "held"));
    await sleeper(r.root, "held");
    await r.run();
    expect(existsSync(r.dir(c0))).toBe(true);
    expect(existsSync(r.dir(c1))).toBe(false);
  });

  test.concurrent("an old clone stays while the worktree of a running card points at it", async () => {
    const r = rig(six);
    const old = r.dir(c0);
    const wt = join(r.home, ".devd/worktrees/card");
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, ".git"), `gitdir: ${old}/.git/worktrees/card\n`);
    await sleeper(wt);
    await r.run();
    expect(existsSync(old)).toBe(true);
    expect(existsSync(r.dir(c1))).toBe(false);
  });

  test.concurrent("a worktree of a card that is not running does not keep the clone", async () => {
    const r = rig(six);
    const wt = join(r.home, ".devd/worktrees/card");
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, ".git"), `gitdir: ${r.dir(c0)}/.git/worktrees/card\n`);
    await r.run();
    expect(existsSync(r.dir(c0))).toBe(false);
  });

  test.concurrent("a folder that does not match the clone name is kept, old as it is", async () => {
    const r = rig(six);
    const odd = ["notes", `${sha("a")}`, `${sha("b")}-x`, `${"c".repeat(39)}-1`, `${sha("d")}-1-2`];
    for (const n of odd) {
      mkdirSync(r.dir(n));
      const t = new Date((NOW - 90 * 86400) * 1000);
      utimesSync(r.dir(n), t, t);
    }
    await r.run();
    for (const n of odd) expect(existsSync(r.dir(n))).toBe(true);
    expect(existsSync(r.dir(c0))).toBe(false);
  });

  test.concurrent("a failed removal is logged and the next clone is still removed", async () => {
    const r = rig(six);
    // The first candidate, the newest clone to remove, fails: the wrapper refuses it and runs
    // the real command for every other path.
    writeFileSync(
      join(r.bin, "rm"),
      `#!/bin/bash\ncase "$*" in *"/${c3}"*) exit 1 ;; esac\nexec ${tool("rm")} "$@"\n`,
      { mode: 0o755 },
    );
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(existsSync(r.dir(c3))).toBe(true);
    for (const n of [c0, c1, c2]) expect(existsSync(r.dir(n))).toBe(false);
    const line = r.line("releases");
    expect(line).toContain(`failed=${r.dir(c3)}`);
    for (const n of [c0, c1, c2]) expect(line).toMatch(new RegExp(`${r.dir(n)}:[1-9][0-9]*`));
  });
});

describe("scripts/disk-cleanup.sh coordination clones", () => {
  const names = ["release-a", "rel-b", "release-c", "rel-d", "release-e", "rel-f"];
  const others = ["scoped-release", "rel-evidence"];

  /** A rig whose coordination folder holds six clones (oldest first) and the entries to keep. */
  function coordRig() {
    const r = rig([]);
    names.forEach((n, i) => {
      mkdirSync(join(r.coord, n, ".git"), { recursive: true });
      writeFileSync(join(r.coord, n, "file.txt"), "x".repeat(5000));
      const t = new Date((NOW - (names.length - i) * 86400) * 1000);
      utimesSync(join(r.coord, n), t, t);
    });
    for (const n of others) mkdirSync(join(r.coord, n, "sub"), { recursive: true });
    writeFileSync(join(r.coord, "release-notes.log"), "log\n");
    writeFileSync(join(r.coord, "rel-patch.diff"), "diff\n");
    const old = new Date((NOW - 90 * 86400) * 1000);
    for (const n of [...others, "release-notes.log", "rel-patch.diff"])
      utimesSync(join(r.coord, n), old, old);
    return r;
  }
  const kept = (r: { coord: string }) =>
    [...others, "release-notes.log", "rel-patch.diff"].every((n) => existsSync(join(r.coord, n)));

  test.concurrent("every old clone goes; every other entry stays", async () => {
    const r = coordRig();
    const res = await r.run();
    expect(res.code).toBe(0);
    for (const n of names) expect(existsSync(join(r.coord, n))).toBe(false);
    expect(kept(r)).toBe(true);
    expect(r.line("releases")).toMatch(new RegExp(`${join(r.coord, "release-a")}:[1-9][0-9]*`));
  });

  test.concurrent("an old clone stays while a real process has its cwd under it", async () => {
    const r = coordRig();
    await sleeper(join(r.coord, "release-a", ".git"));
    await r.run();
    expect(existsSync(join(r.coord, "release-a"))).toBe(true);
    expect(existsSync(join(r.coord, "rel-b"))).toBe(false);
    expect(kept(r)).toBe(true);
  });

  test.concurrent("an old clone stays while a real process holds a file of it open, cwd elsewhere", async () => {
    const r = coordRig();
    symlinkSync(join(r.coord, "release-a", "file.txt"), join(r.root, "held"));
    await sleeper(r.root, "held");
    await r.run();
    expect(existsSync(join(r.coord, "release-a"))).toBe(true);
    expect(existsSync(join(r.coord, "rel-b"))).toBe(false);
  });

  test.concurrent("an old clone stays while the worktree of a running card points at it", async () => {
    const r = coordRig();
    const wt = join(r.home, ".devd/worktrees/card");
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, ".git"), `gitdir: ${join(r.coord, "release-a")}/.git/worktrees/card\n`);
    await sleeper(wt);
    await r.run();
    expect(existsSync(join(r.coord, "release-a"))).toBe(true);
    expect(existsSync(join(r.coord, "rel-b"))).toBe(false);
  });
});

describe("scripts/disk-cleanup.sh scratch folders", () => {
  const old = new Date((NOW - 3 * 86400) * 1000);
  const make = (dir: string, name: string, when = old) => {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "f"), "x".repeat(2000));
    utimesSync(join(dir, name), when, when);
  };

  test.concurrent("pmv-scratch: a Done card's folder goes; an open card's stays", async () => {
    const r = rig([]);
    make(r.pmv, "MOX-1-abc123");
    make(r.pmv, "stale-MOX-3-abc123");
    make(r.pmv, "MOX-2-abc123");
    mkdirSync(join(r.coord, "release-MOX-2-clone/.git"), { recursive: true });
    // Old only after `.git` exists: creating it moves the parent's time.
    utimesSync(join(r.coord, "release-MOX-2-clone"), old, old);
    await r.run();
    expect(existsSync(join(r.coord, "release-MOX-2-clone"))).toBe(true);
    expect(existsSync(join(r.pmv, "MOX-1-abc123"))).toBe(false);
    expect(existsSync(join(r.pmv, "stale-MOX-3-abc123"))).toBe(false);
    expect(existsSync(join(r.pmv, "MOX-2-abc123"))).toBe(true);
  });

  test.concurrent("a Done card's folder younger than 24 hours is kept", async () => {
    const r = rig([]);
    make(r.pmv, "MOX-1-young", new Date((NOW - 3600) * 1000));
    await r.run();
    expect(existsSync(join(r.pmv, "MOX-1-young"))).toBe(true);
  });

  test.concurrent("an old entry with no card id goes; a young one stays; the removals are logged", async () => {
    const r = rig([]);
    make(r.pmv, "plain");
    make(r.tmp, "scratch-old");
    make(r.tmp, "scratch-young", new Date((NOW - 3600) * 1000));
    await r.run();
    expect(existsSync(join(r.pmv, "plain"))).toBe(false);
    expect(existsSync(join(r.tmp, "scratch-old"))).toBe(false);
    expect(existsSync(join(r.tmp, "scratch-young"))).toBe(true);
    expect(r.line("releases")).toMatch(new RegExp(`${join(r.tmp, "scratch-old")}:[1-9][0-9]*`));
  });

  test.concurrent("the keep list, evals and ~/work are never touched", async () => {
    const r = rig([]);
    const devdHome = join(r.home, ".devd");
    for (const n of ["devd.db", "config.json", "decisions.md", "proof-MOX-2.txt"]) {
      mkdirSync(devdHome, { recursive: true });
      writeFileSync(join(devdHome, n), "keep");
      utimesSync(join(devdHome, n), old, old);
    }
    make(join(devdHome, "evals"), "set-one");
    make(join(r.home, "work"), "session");
    await r.run();
    for (const n of ["devd.db", "config.json", "decisions.md", "proof-MOX-2.txt"])
      expect(existsSync(join(devdHome, n))).toBe(true);
    expect(existsSync(join(devdHome, "evals/set-one"))).toBe(true);
    expect(existsSync(join(r.home, "work/session"))).toBe(true);
  });
});
