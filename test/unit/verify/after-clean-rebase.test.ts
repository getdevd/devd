import { describe, expect, test } from "bun:test";
import { ok } from "../../../src/core/result.ts";
import type { CarryRecord, EarlierResult, GitText } from "../../../src/verify/carry.ts";

// The code under test is loaded inside each test, so a base without it fails by assertion.
const lib = await import("../../../src/verify/carry.ts").catch(() => null);
const conf = await import("../../../src/core/config.ts").catch(() => null);

function carry() {
  expect(lib?.planAfterCleanRebase).toBeDefined();
  expect(lib?.mergeGuard).toBeDefined();
  if (lib === null) throw new Error("the carry module is missing");
  return lib;
}

function skipConfig() {
  expect(conf?.AfterCleanRebase).toBeDefined();
  if (!conf?.AfterCleanRebase) throw new Error("the setting is missing");
  return conf.AfterCleanRebase.parse({
    review: "skip-if-same-patch",
    tests: "skip",
    lint: "run",
    fix_check: "run",
  });
}

function defaultConfig() {
  const parsed = conf?.RepoConfig.parse({
    lint: ["l"],
    test: ["t"],
    test_report: "r.xml",
    verify: {},
  });
  return parsed?.verify?.after_clean_rebase;
}

const OLD = { base: "base1", head: "headA", tree: "treeA", passed: true, reviewPassed: true };
const NOW = { base: "base2", head: "headB" };

/** A git stub: the patch id comes from the diff text, the files from the two ranges. */
function fakeGit(opts: { patch: string; mine: string[]; delta: string[] }): GitText {
  return async (args, stdin) => {
    if (args[0] === "patch-id") return ok(`${stdin?.trim()} 0000`);
    if (args[0] !== "diff") return ok("");
    if (args.includes("--name-only")) {
      const files = args.includes("base1") ? opts.delta : opts.mine;
      return ok(files.map((f) => `${f}\0`).join(""));
    }
    // The branch diff before the rebase is `base1 headA`.
    return ok(args.includes("headA") ? "same-patch" : opts.patch);
  };
}

const CLEAN = { from_tree: "treeA", to_head: "headB" };
const facts = (
  git: GitText,
  earlier: EarlierResult | null = OLD,
  rebase: typeof CLEAN | null = CLEAN,
) => carry().readCarryFacts(git, earlier, NOW, rebase);

describe("after a clean rebase", () => {
  test("default runs everything", async () => {
    expect(defaultConfig()).toEqual({ review: "run", tests: "run", lint: "run", fix_check: "run" });
    const f = await facts(fakeGit({ patch: "same-patch", mine: ["a.ts"], delta: ["b.ts"] }));
    if (!f.ok) throw new Error(f.error);
    const plan = carry().planAfterCleanRebase(defaultConfig() ?? skipConfig(), f.value);
    expect(plan).toEqual({
      review: "run",
      tests: "run",
      lint: "run",
      fix_check: "run",
      skips: [],
    });
  });

  test("skip config skips review and tests", async () => {
    const f = await facts(fakeGit({ patch: "same-patch", mine: ["a.ts"], delta: ["b.ts"] }));
    if (!f.ok) throw new Error(f.error);
    const plan = carry().planAfterCleanRebase(skipConfig(), f.value);
    expect(plan.review).toBe("skip");
    expect(plan.tests).toBe("skip");
    expect(plan.lint).toBe("run");
    expect(plan.fix_check).toBe("run");
    const text = carry().skipLines(plan.skips);
    expect(text.split("\n").filter(Boolean)).toHaveLength(2);
    expect(text).toContain("skipped review:");
    expect(text).toContain("skipped tests:");
    expect(text.match(/CARRIED_FROM=headA/g)).toHaveLength(2);
  });

  test("overlap or new patch-id runs everything", async () => {
    const overlap = await facts(fakeGit({ patch: "same-patch", mine: ["a.ts"], delta: ["a.ts"] }));
    if (!overlap.ok) throw new Error(overlap.error);
    const p1 = carry().planAfterCleanRebase(skipConfig(), overlap.value);
    expect(p1.review).toBe("run");
    // Tests do not depend on the overlap rule, only on the patch id.
    expect(p1.skips.map((s) => s.step)).toEqual(["tests"]);

    const changed = await facts(fakeGit({ patch: "other-patch", mine: ["a.ts"], delta: ["b.ts"] }));
    if (!changed.ok) throw new Error(changed.error);
    const p2 = carry().planAfterCleanRebase(skipConfig(), changed.value);
    expect(p2).toEqual({ review: "run", tests: "run", lint: "run", fix_check: "run", skips: [] });
  });

  test("no prior pass runs the step", async () => {
    const git = fakeGit({ patch: "same-patch", mine: ["a.ts"], delta: ["b.ts"] });
    const run = async (earlier: EarlierResult | null) => {
      const f = await facts(git, earlier);
      if (!f.ok) throw new Error(f.error);
      return carry().planAfterCleanRebase(skipConfig(), f.value);
    };
    expect((await run(null)).skips).toEqual([]);
    // Only a step with its own prior PASS skips: review PASS with tests FAIL, and the reverse.
    const testsFailed = await run({ ...OLD, passed: false });
    expect(testsFailed.skips.map((s) => s.step)).toEqual(["review"]);
    const noReview = await run({ ...OLD, reviewPassed: false });
    expect(noReview.review).toBe("run");
    expect(noReview.tests).toBe("skip");
    const neither = await run({ ...OLD, passed: false, reviewPassed: false });
    expect(neither.skips).toEqual([]);
    // The same base is no rebase.
    expect((await run({ ...OLD, base: NOW.base })).skips).toEqual([]);
  });
});

describe("what counts as a clean rebase", () => {
  const git = fakeGit({ patch: "same-patch", mine: ["a.ts"], delta: ["b.ts"] });
  const plan = async (rebase: typeof CLEAN | null, earlier = OLD) => {
    const f = await facts(git, earlier, rebase);
    if (!f.ok) throw new Error(f.error);
    return carry().planAfterCleanRebase(skipConfig(), f.value);
  };

  test("a conflicted rebase runs every step even with the same patch id", async () => {
    // A rebase by hand leaves no record from devd ship; a stale one names other heads.
    expect((await plan(null)).skips).toEqual([]);
    expect((await plan({ from_tree: "treeX", to_head: "headB" })).skips).toEqual([]);
    expect((await plan({ from_tree: "treeA", to_head: "headZ" })).skips).toEqual([]);
    expect((await plan(CLEAN)).skips).toHaveLength(2);
  });

  test("CARRIED_FROM names the original PASS head after two clean rebases", async () => {
    const first = await plan(CLEAN);
    expect(first.skips.map((s) => s.carriedFrom)).toEqual(["headA", "headA"]);
    // The second verify's earlier result is the carried one at headB.
    const again = { ...OLD, head: "headB", tree: "treeB", origin: "headA" };
    const f = await carry().readCarryFacts(
      git,
      again,
      { base: "base3", head: "headC" },
      {
        from_tree: "treeB",
        to_head: "headC",
      },
    );
    if (!f.ok) throw new Error(f.error);
    const second = carry().planAfterCleanRebase(skipConfig(), f.value);
    expect(second.skips.map((s) => s.carriedFrom)).toEqual(["headA", "headA"]);
  });
});

const record = (over: Partial<CarryRecord> = {}): CarryRecord => ({
  carried_from: "headA",
  head: "headB",
  patch_id: "p1",
  skipped: ["review", "tests"],
  lint_passed: true,
  fix_check_passed: true,
  ...over,
});

describe("the merge guard", () => {
  test("merge guard needs carry record", () => {
    const input = { verifiedHead: "headA", prHead: "headB", patchId: "p1" };
    expect(carry().mergeGuard({ ...input, carry: null }).ok).toBe(false);
    expect(carry().mergeGuard({ ...input, carry: record({ patch_id: "p2" }) }).ok).toBe(false);
    // Lint and the fix check must each have passed on this head: failed, missing, or stale.
    for (const over of [
      { lint_passed: false },
      { lint_passed: null },
      { fix_check_passed: false },
      { fix_check_passed: null },
      { head: "headOld" },
    ]) {
      expect(carry().mergeGuard({ ...input, carry: record(over) }).ok).toBe(false);
    }
    expect(carry().mergeGuard({ ...input, carry: record() }).ok).toBe(true);
    expect(carry().mergeGuard({ ...input, prHead: "headA", carry: null }).ok).toBe(true);
  });

  test("second rebase needs a new record", () => {
    const res = carry().mergeGuard({
      verifiedHead: "headA",
      prHead: "headC",
      patchId: "p1",
      carry: record(),
    });
    expect(res.ok).toBe(false);
    const fresh = carry().mergeGuard({
      verifiedHead: "headB",
      prHead: "headC",
      patchId: "p1",
      carry: record({ carried_from: "headB", head: "headC" }),
    });
    expect(fresh.ok).toBe(true);
  });
});
