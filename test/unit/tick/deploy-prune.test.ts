import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type DeployCtx, runStagingDeploys } from "../../../src/tick/deploy-run.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const repo = tempDir();
  mkdirSync(join(repo, ".devd"));
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["l"],
      test: ["t"],
      test_report: "r.xml",
      release: { mode: "merge", staging_command: ["deploy"] },
    }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const env = { HOME: home };
  const { factory } = fakeFactory({ c: new FakeTracker([]) });
  const bare = tempDir();
  const projects = { p: { repo }, q: { repo }, r: { repo: bare } };
  const ctx: DeployCtx = {
    config: { projects },
    store,
    env,
    tracker: factory,
    failed: false,
    tally: newTally(),
    seams: { clone: async () => null, head: async () => null, commitsAfter: async () => 0 },
    life: {
      clock: new FakeClock(1_000),
      runner: { detach: async () => ok(undefined) },
    },
  };
  /** One tick pass of the deploy rule for `project`: it prunes and starts no run. */
  const prune = (project: string) => runStagingDeploys(ctx, project, []);
  /** Launch order is the call order; the name is the commit's letter, the age is `mtime`. */
  const run = (project: string, letter: string, finished: boolean, mtime: number) => {
    const commit = letter.repeat(40);
    store.appendEvent("deploy.launch", { project, commit, attempt: 1 });
    if (finished) store.appendEvent("deploy.result", { project, commit, attempt: 1, exit: 0 });
    const dir = join(home, ".devd", "deploy", project, `${commit}-1`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "output.txt"), "x".repeat(100));
    utimesSync(dir, mtime, mtime);
    return dir;
  };
  /** A launch and a finished result, with no directory made. */
  const launched = (project: string, letter: string) => {
    const commit = letter.repeat(40);
    store.appendEvent("deploy.launch", { project, commit, attempt: 1 });
    store.appendEvent("deploy.result", { project, commit, attempt: 1, exit: 0 });
  };
  return { home, run, prune, launched };
}

describe("the tick prune of deploy run directories", () => {
  test("keeps the newest 3 by launch order, not by name or modification time", async () => {
    const w = world();
    // Launch order: e, c, a, d, b. Names and mtimes run the other way.
    const dirs = [
      w.run("p", "e", true, 5000),
      w.run("p", "c", true, 4000),
      w.run("p", "a", true, 1000),
      w.run("p", "d", true, 3000),
      w.run("p", "b", true, 2000),
    ];
    const other = [0, 1, 2, 3].map((i) => w.run("q", "fghi".charAt(i), true, i + 1));
    await w.prune("p");
    expect(dirs.map((d) => existsSync(d))).toEqual([false, false, true, true, true]);
    expect(other.every((d) => existsSync(d))).toBe(true);
    await w.prune("q");
    expect(other.map((d) => existsSync(d))).toEqual([false, true, true, true]);
  });

  test("keeps a run with a launch and no result, however old", async () => {
    const w = world();
    const open = w.run("p", "a", false, 1);
    const done = ["b", "c", "d", "e"].map((l, i) => w.run("p", l, true, 10 + i));
    await w.prune("p");
    expect(existsSync(open)).toBe(true);
    expect(done.map((d) => existsSync(d))).toEqual([false, true, true, true]);
  });

  test("removes nothing outside the deploy directory and survives a failed removal", async () => {
    const w = world();
    const outside = tempDir();
    writeFileSync(join(outside, "keep.txt"), "k");
    // The oldest run cannot be removed: its subdirectory is read-only.
    const locked = w.run("p", "a", true, 1);
    const sub = join(locked, "sub");
    mkdirSync(sub);
    writeFileSync(join(sub, "f"), "x");
    chmodSync(sub, 0o500);
    // The next run is a link that leaves the deploy directory: only the link goes.
    const link = join(w.home, ".devd", "deploy", "p", `${"f".repeat(40)}-1`);
    symlinkSync(outside, link);
    w.launched("p", "f");
    const rest = ["b", "c", "d"].map((l, i) => w.run("p", l, true, i));
    const stray = join(w.home, ".devd", "deploy", "p", "stray");
    mkdirSync(stray);
    try {
      await w.prune("p");
    } finally {
      chmodSync(sub, 0o700);
    }
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
    expect(existsSync(link)).toBe(false);
    expect(existsSync(locked)).toBe(true);
    expect(existsSync(stray)).toBe(true);
    expect(rest.every((d) => existsSync(d))).toBe(true);
  });

  test("does not follow a symlinked project directory, and prunes a project with no staging command", async () => {
    const w = world();
    const outside = tempDir();
    const kept = ["a", "b", "c", "d"].map((l) => {
      const commit = l.repeat(40);
      mkdirSync(join(outside, `${commit}-1`));
      w.launched("p", l);
      return join(outside, `${commit}-1`);
    });
    mkdirSync(join(w.home, ".devd", "deploy"), { recursive: true });
    symlinkSync(outside, join(w.home, ".devd", "deploy", "p"));
    await w.prune("p");
    expect(kept.every((d) => existsSync(d))).toBe(true);
    // A project whose repo config has no staging command still gets its old runs removed.
    const old = ["e", "f", "g", "h"].map((l) => w.run("r", l, true, 1));
    await w.prune("r");
    expect(old.map((d) => existsSync(d))).toEqual([false, true, true, true]);
  });
});
