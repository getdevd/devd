import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";

type Helper = typeof import("../../helpers/card-worktree.ts");
const loadHelper = async (): Promise<Helper> => {
  const mod = await import("../../helpers/card-worktree.ts").catch(() => null);
  expect(mod?.cardBranch).toBeDefined();
  if (mod === null) throw new Error("no helper");
  return mod;
};

import { legacyStore } from "../../helpers/legacy-spec-store.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STORED = "## Goal\n\nDo the thing.\n";

/** The hold of a card whose text is `text` and whose PASS reviewed `STORED`, as a store before the spec state held it. */
async function held(text: string): Promise<string[]> {
  const mod = await import("../../../src/tick/scope.ts").catch(() => null);
  expect(mod?.scopeOf).toBeDefined();
  const store = legacyStore(text, [STORED], "PASS", "B-1");
  try {
    store.appendEvent("tick.deferral", {
      card: "B-1",
      stage: "scope-hold",
      error: "scope-hold",
      paths: ["src/x.ts"],
    });
    return mod?.scopeOf(store, "B-1", [], text) ?? ["missing"];
  } finally {
    store.close();
  }
}

test("a leading blank line clears the hold", async () => {
  expect(await held(`\n${STORED}`)).toEqual([]);
});

test("trailing whitespace clears the hold", async () => {
  expect(await held(`${STORED}\n\n`)).toEqual([]);
});

test("a changed word keeps the hold", async () => {
  expect(await held(STORED.replace("thing", "other"))).toEqual(["src/x.ts"]);
});

const DECIDED =
  "## Goal\n\nx\n\n## Decided\n\nD1 | scope: src/a.ts | topic: file the change touches | reason: r\n";

const Reply = z.object({ applied: z.number(), scope: z.array(z.string()).optional() });

async function setup() {
  const mod = await import("../../../src/tick/scope.ts").catch(() => null);
  const ops = await import("../../../src/cli/hq-ops.ts").catch(() => null);
  expect(mod?.currentBranchPaths).toBeDefined();
  expect(ops?.HQ_OPS).toBeDefined();
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(`${tempDir()}/devd.db`, clock);
  if (!opened.ok || mod === null || ops === null) throw new Error("store");
  const store = opened.value;
  store.addSpecReview({
    card_id: "B-2",
    round: 1,
    verdict: "PASS",
    reply: "",
    draft_sha256: createHash("sha256").update(DECIDED).digest("hex"),
    draft: DECIDED,
  });
  seedSpecState(store, "B-2", "PASS", DECIDED);
  // The last review saw both files, as it did before the revert.
  store.appendEvent("review.call", { card: "B-2", paths: ["src/a.ts", "src/spawn.ts"] });
  const raise = async (branch: ReturnType<Helper["cardBranch"]>) => {
    const paths = await mod.currentBranchPaths([branch.cwd], "B-2", clock, branch.readChange);
    const op = ops.HQ_OPS.raiseCap;
    if (op === undefined) throw new Error("no raiseCap op");
    const input = { card: "B-2", text: DECIDED, ...(paths === null ? {} : { paths }) };
    return Reply.parse(
      await op.run(store, input, { from: "test", owned: [], kind: "owner", sessionId: null }, {}),
    );
  };
  return { store, raise };
}

test("raise-cap accepts a file that was edited and then reverted", async () => {
  // spawn.ts was edited and then reverted: the branch now changes src/a.ts alone.
  const { cardBranch } = await loadHelper();
  const branch = cardBranch("B-2", ["src/a.ts"]);
  const { store, raise } = await setup();
  try {
    const got = await raise(branch);
    expect(got.scope ?? []).toEqual([]);
    expect(got.applied).toBeGreaterThan(0);
  } finally {
    store.close();
  }
});

test("raise-cap refuses a file in the branch diff that no scope names", async () => {
  const { cardBranch } = await loadHelper();
  const branch = cardBranch("B-2", ["src/a.ts", "src/spawn.ts"]);
  const { store, raise } = await setup();
  try {
    const got = await raise(branch);
    expect(got.applied).toBe(0);
    expect(got.scope).toEqual(["src/spawn.ts"]);
  } finally {
    store.close();
  }
});

test("the check leaves the review events unchanged", async () => {
  // spawn.ts was edited and then reverted: the branch now changes src/a.ts alone.
  const { cardBranch } = await loadHelper();
  const branch = cardBranch("B-2", ["src/a.ts"]);
  const { store, raise } = await setup();
  try {
    const before = JSON.stringify(store.eventsOfKind("review.call"));
    await raise(branch);
    expect(JSON.stringify(store.eventsOfKind("review.call"))).toBe(before);
    expect(store.eventsOfKind("review.call")).toHaveLength(1);
  } finally {
    store.close();
  }
});

test("a worktree on another branch is not read as the card's branch", async () => {
  const mod = await import("../../../src/tick/scope.ts").catch(() => null);
  expect(mod?.currentBranchPaths).toBeDefined();
  const { cardBranch } = await loadHelper();
  const branch = cardBranch("B-2", ["src/a.ts"]);
  // The same worktree, but its admin directory says HEAD is another branch.
  writeFileSync(join(branch.cwd, ".git", "worktrees", "B-2", "HEAD"), "ref: refs/heads/other\n");
  const paths = await mod?.currentBranchPaths(
    [branch.cwd],
    "B-2",
    new FakeClock(1),
    branch.readChange,
  );
  expect(paths).toBeNull();
});

test("scope reads an inherited branch only when that exact path and branch are recorded", async () => {
  const mod = await import("../../../src/tick/scope.ts");
  const { cardBranch } = await loadHelper();
  const branch = cardBranch("B-2", ["src/a.ts"]);
  const tree = join(branch.cwd, ".devd", "worktrees", "B-2");
  writeFileSync(
    join(branch.cwd, ".git", "worktrees", "B-2", "HEAD"),
    "ref: refs/heads/existing-feature\n",
  );
  const clock = new FakeClock(1_800_000_000_000);
  expect(await mod.currentBranchPaths([], "B-2", clock, branch.readChange, [tree])).toBeNull();
  expect(
    await mod.currentBranchPaths(
      [],
      "B-2",
      clock,
      branch.readChange,
      [tree],
      [
        {
          card_id: "B-2",
          machine: "hq",
          path: tree,
          branch: "existing-feature",
          created_at: 1,
          retained: true,
        },
      ],
    ),
  ).toEqual(["src/a.ts"]);
});

test("scope without an explicit cwd uses the retained HQ worktree", async () => {
  const mod = await import("../../../src/tick/scope.ts");
  const { cardBranch } = await loadHelper();
  const branch = cardBranch("B-2", ["src/a.ts"]);
  const tree = join(branch.cwd, ".devd", "worktrees", "B-2");
  writeFileSync(
    join(branch.cwd, ".git", "worktrees", "B-2", "HEAD"),
    "ref: refs/heads/existing-feature\n",
  );
  const rows = [
    {
      card_id: "B-2",
      machine: "hq",
      path: tree,
      branch: "existing-feature",
      created_at: 1,
      retained: true,
    },
  ];
  expect(
    await mod.currentBranchPaths(
      ["/unrelated"],
      "B-2",
      new FakeClock(1),
      branch.readChange,
      [],
      rows,
    ),
  ).toEqual(["src/a.ts"]);
});
