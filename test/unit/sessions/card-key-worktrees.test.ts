import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { UNRESOLVED_NAMESPACE } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import type { WorktreeRow } from "../../../src/core/store.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { createRelocator } from "../../../src/sessions/relocate.ts";
import { currentBranchPaths } from "../../../src/tick/scope.ts";
import { cardBranch } from "../../helpers/card-worktree.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { fakeWorker, startedReply } from "../../helpers/fake-worker.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { rowOf } from "./relocate-push-row.ts";

const A = "lower-workspace_AGX-4";
const B = "acme-ai_AGX-4";

/** A worktree directory at `path` whose admin HEAD names `branch`, as a stored row records it. */
function tree(path: string, branch: string): void {
  mkdirSync(path, { recursive: true });
  const admin = join(path, ".admin");
  mkdirSync(admin, { recursive: true });
  writeFileSync(join(admin, "HEAD"), `ref: refs/heads/${branch}\n`);
  writeFileSync(join(path, ".git"), `gitdir: ${admin}\n`);
}

const row = (card: string, path: string, branch: string, extra: Partial<WorktreeRow> = {}) => ({
  card_id: card,
  machine: "hq",
  path,
  branch,
  created_at: 1,
  ...extra,
});

/** A reader that reports the changed file of the worktree directory it is given. */
const readerOf = (byPath: Record<string, string>) => async (cwd: string) =>
  ok({
    baseCommit: "b",
    headCommit: "h",
    headTree: "t",
    diff: `diff --git a/${byPath[cwd]} b/${byPath[cwd]}\n`,
    files: [],
    omitted: [],
  });

describe("scope lookup of two cards with one bare id", () => {
  const clock = new FakeClock(1);

  test("each card reads the diff of its own stored path and branch, retained or not", async () => {
    const root = tempDir();
    const pa = join(root, "wt-a");
    const pb = join(root, "wt-b");
    tree(pa, "feature/a");
    tree(pb, "feature/b");
    const rows = [row(A, pa, "feature/a"), row(B, pb, "feature/b")];
    const read = readerOf({ [pa]: "src/a.ts", [pb]: "src/b.ts" });
    expect(await currentBranchPaths([], A, clock, read, [], rows)).toEqual(["src/a.ts"]);
    expect(await currentBranchPaths([], B, clock, read, [], rows)).toEqual(["src/b.ts"]);
  });

  test("a key with no row builds its path from the key", async () => {
    const one = cardBranch(A, ["src/a.ts"]);
    expect(await currentBranchPaths([one.cwd], A, clock, one.readChange, [], [])).toEqual([
      "src/a.ts",
    ]);
  });

  test("a built path that a row of another card holds is refused", async () => {
    const one = cardBranch(A, ["src/a.ts"]);
    const built = join(one.cwd, ".devd", "worktrees", A);
    const rows = [row(B, built, "feature/b")];
    expect(await currentBranchPaths([one.cwd], A, clock, one.readChange, [], rows)).toBeNull();
  });

  test("two rows for one key and machine make the lookup refuse", async () => {
    const root = tempDir();
    const p1 = join(root, "wt-1");
    const p2 = join(root, "wt-2");
    tree(p1, "x");
    tree(p2, "y");
    const rows = [row(A, p1, "x"), row(A, p2, "y")];
    const read = readerOf({ [p1]: "src/1.ts", [p2]: "src/2.ts" });
    expect(await currentBranchPaths([], A, clock, read, [], rows)).toBeNull();
  });

  test("an unresolved key is never looked up", async () => {
    const key = `${UNRESOLVED_NAMESPACE}_AGX-4`;
    const one = cardBranch(key, ["src/a.ts"]);
    expect(await currentBranchPaths([one.cwd], key, clock, one.readChange, [], [])).toBeNull();
  });
});

describe("relocation of a card to another machine", () => {
  const STORED = "feature/stored";

  /** `rowsFor` gets the destination repo path, so a row can hold the path that the key builds. */
  function rig(rowsFor: (repo: string) => readonly WorktreeRow[], card = A) {
    const root = tempDir();
    const repo = join(root, "new");
    const calls: string[] = [];
    const transport: Transport = {
      exec: async (_machine, argv) => {
        if (argv[0] === "test") return ran(1);
        calls.push(argv.slice(3).join(" "));
        return ran(0, `${"a".repeat(40)}\trefs/heads/${STORED}\n`);
      },
    };
    const worker = fakeWorker([startedReply({ cwd: join(repo, ".devd/worktrees", A) })]);
    const relocator = createRelocator({
      machines: {},
      transport,
      worker,
      git: async () => err("no local git"),
      version: "1",
      worktreeRows: () => rowsFor(repo),
      cardText: () => ok({ connection: "c", title: "t", description: "d" }),
    });
    const old = { ...rowOf(join(root, "old", "wt"), "old"), card_id: card, name: `eng:${card}` };
    const go = () => relocator.start(old, { machine: "new", repoPath: repo }, "go");
    return { go, worker, calls, old };
  }

  test("a destination row that holds the built path refuses the move", async () => {
    const r = rig((repo) => [
      row(B, join(repo, ".devd", "worktrees", A), "feature/b", { machine: "new" }),
    ]);
    const res = await r.go();
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain(B);
    expect(r.worker.starts).toHaveLength(0);
  });

  test("the row's own branch is kept, not the branch the key builds", async () => {
    const r = rig(() => [row(A, "/old/wt", STORED, { machine: "old" })]);
    expect((await r.go()).ok).toBe(true);
    expect(r.calls.some((c) => c.includes(STORED))).toBe(true);
    expect(r.calls.some((c) => c.includes(`${A}:${A}`) || c.includes(`refs/heads/${A}`))).toBe(
      false,
    );
  });

  test("an unresolved key is not moved", async () => {
    const r = rig(() => [], "unresolved_AGX-4");
    const res = await r.go();
    expect(res.ok).toBe(false);
    expect(r.worker.starts).toHaveLength(0);
  });
});
