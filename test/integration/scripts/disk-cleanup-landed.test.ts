/**
 * A worktree that devd marked is removed once its card landed, whatever way it landed: the head
 * need not be an ancestor of the default branch. Dirty, in use, and later-committed ones stay.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, makeRig, makeStore, NOW } from "../../helpers/cleanup-rig.ts";

const COMMIT = NOW - 5000;

describe("scripts/disk-cleanup.sh landed cards", () => {
  test("a marked worktree of a landed card goes; late, busy and unmarked ones stay", async () => {
    const r = await makeRig({ landed: [] });
    const t1 = await r.squashed("T-1", "T-1", COMMIT);
    // T-1d: its head is origin's main, while the primary's local main is one commit behind.
    const t1d = r.wt("T-1d");
    await git(r.repo, ["worktree", "add", "-q", "-b", "devd/T-1d", t1d, "main"]);
    writeFileSync(join(t1d, "d.txt"), "d\n");
    await git(t1d, ["add", "."]);
    await git(t1d, ["commit", "-q", "-m", "direct"], COMMIT);
    await git(t1d, ["push", "-q", "origin", "HEAD:main"]);
    await git(r.repo, ["fetch", "-q", "origin"]);
    await r.mark(t1d, "T-4");
    const t2 = await r.squashed("T-2", "T-2", NOW - 100);
    const t3 = await r.squashed("T-3", "T-3", COMMIT);
    const u1 = await r.squashed("U-1", null, COMMIT);
    r.fakeProc(70, { environ: `A=b\0DEVD_WORKTREE=${t3}\0` });
    r.writeLanded([
      ["T-1", COMMIT + 60],
      ["T-4", COMMIT + 60],
      ["T-2", NOW - 200],
      ["T-3", COMMIT + 60],
      ["U-1", COMMIT + 60],
    ]);
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(existsSync(t1)).toBe(false);
    expect(existsSync(t1d)).toBe(false);
    expect(r.decision(t1)).toContain("decision=removed");
    expect(r.decision(t1)).toContain("reason=card\\ landed");
    expect(r.decision(t1d)).toContain("reason=card\\ landed");
    expect(existsSync(t2)).toBe(true);
    expect(r.decision(t2)).toContain("reason=commit\\ after\\ landing");
    expect(existsSync(t3)).toBe(true);
    expect(r.decision(t3)).toContain("reason=in\\ use");
    expect(existsSync(u1)).toBe(true);
    expect(r.decision(u1)).toContain("unmerged\\ or\\ unverifiable\\ commit");

    // An old landed file is "not read": a fresh copy of T-1 stays.
    await git(r.repo, ["branch", "-q", "-D", "devd/T-1"]);
    const again = await r.squashed("T-1", "T-1", COMMIT);
    r.writeLanded([["T-1", COMMIT + 60]], 16 * 60);
    await r.run();
    expect(existsSync(again)).toBe(true);
    expect(
      r
        .log()
        .split("\n")
        .filter((l) => l.includes(`path=${again} `))
        .at(-1),
    ).toContain("unmerged\\ or\\ unverifiable\\ commit");
  });

  test("a landed card that is still open loses its marked worktree; a dirty one stays", async () => {
    const r = await makeRig({ open: ["T-1"], landed: [] });
    const t1 = await r.squashed("T-1", "T-1", COMMIT);
    const t5 = await r.squashed("T-5", "T-5", COMMIT);
    writeFileSync(join(t5, "dirty.txt"), "x\n");
    r.writeLanded([
      ["T-1", COMMIT + 60],
      ["T-5", NOW - 30 * 86_400],
    ]);
    await r.run();
    expect(existsSync(t1)).toBe(false);
    expect(r.decision(t1)).toContain("reason=card\\ landed");
    expect(existsSync(t5)).toBe(true);
    expect(r.decision(t5)).toContain("reason=dirty");
  });

  test("a detached marked worktree keeps its commit reachable; a ref that cannot be written holds it", async () => {
    const r = await makeRig({ landed: [] });
    const make = async () => {
      const path = r.wt("T-6-codex");
      await git(r.repo, ["worktree", "add", "-q", "--detach", path, "main"]);
      writeFileSync(join(path, "c.txt"), "c\n");
      await git(path, ["add", "."]);
      await git(path, ["commit", "-q", "-m", "detached"], COMMIT);
      await r.mark(path, "T-6");
      return { path, head: await git(path, ["rev-parse", "HEAD"]) };
    };
    r.writeLanded([["T-6", COMMIT + 60]]);

    const refs = join(r.repo, ".git/refs");
    const held = await make();
    chmodSync(refs, 0o555);
    try {
      await r.run();
    } finally {
      chmodSync(refs, 0o755);
    }
    expect(existsSync(held.path)).toBe(true);
    expect(r.decision(held.path)).toContain("reason=ref\\ not\\ written");

    await r.run();
    expect(existsSync(held.path)).toBe(false);
    const listed = await git(r.repo, [
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      "refs/devd/removed/",
    ]);
    expect(listed).toBe(`refs/devd/removed/T-6-${NOW}-${held.head.slice(0, 12)} ${held.head}`);

    // A head that the upstream holds needs no ref: a read-only refs folder does not hold it.
    const path = r.wt("T-6-codex");
    await git(r.repo, ["worktree", "add", "-q", "--detach", path, "origin/main"]);
    await r.mark(path, "T-6");
    chmodSync(refs, 0o555);
    try {
      await r.run();
    } finally {
      chmodSync(refs, 0o755);
    }
    expect(existsSync(path)).toBe(false);
  });

  test("two detached worktrees of one owner each keep their own commit reachable", async () => {
    const r = await makeRig({ landed: [] });
    const heads: string[] = [];
    for (const [i, name] of ["T-6-a", "T-6-b"].entries()) {
      const path = r.wt(name);
      await git(r.repo, ["worktree", "add", "-q", "--detach", path, "main"]);
      writeFileSync(join(path, "c.txt"), `${i}\n`);
      await git(path, ["add", "."]);
      await git(path, ["commit", "-q", "-m", `detached ${i}`], COMMIT);
      await r.mark(path, "T-6");
      heads.push(await git(path, ["rev-parse", "HEAD"]));
    }
    r.writeLanded([["T-6", COMMIT + 60]]);
    await r.run();
    expect(existsSync(r.wt("T-6-a"))).toBe(false);
    expect(existsSync(r.wt("T-6-b"))).toBe(false);
    const listed = await git(r.repo, [
      "for-each-ref",
      "--format=%(objectname)",
      "refs/devd/removed/",
    ]);
    expect(listed.split("\n").sort()).toEqual([...heads].sort());
  });

  test("HQ and the Mac read landings from their own store, read-only", async () => {
    const run = async (sessions: Parameters<typeof makeStore>[2]) => {
      const r = await makeRig({ worker: false, open: null });
      const t1 = await r.squashed("T-1", "T-1", COMMIT);
      const db = makeStore(r.home, [["T-1", COMMIT + 60]], sessions);
      const before = readFileSync(db);
      await r.run();
      expect(readFileSync(db).equals(before)).toBe(true);
      return { r, t1 };
    };
    const landed = await run([]);
    expect(existsSync(landed.t1)).toBe(false);
    expect(landed.r.decision(landed.t1)).toContain("reason=card\\ landed");
    const live = await run([{ card: "T-1", cwd: "/w", status: "running" }]);
    expect(existsSync(live.t1)).toBe(true);
  });
});
