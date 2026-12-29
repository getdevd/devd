import { describe, expect, test } from "bun:test";
import type { PriorFinding, StoredFinding } from "../../../src/gates/review/lineage.ts";
import { buildPrompt } from "../../../src/gates/review/prompt.ts";
import { settle } from "../../../src/gates/review/settle.ts";

const DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -4 +4,2 @@",
  "-old",
  "+new one",
  "+new two",
  "@@ -20,2 +21,0 @@",
  "-gone",
  "-gone too",
  "diff --git a/src/old.ts b/src/old.ts",
  "deleted file mode 100644",
  "--- a/src/old.ts",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
  "-x",
  "-y",
  "diff --git a/src/r.ts b/src/r2.ts",
  "similarity index 100%",
  "rename from src/r.ts",
  "rename to src/r2.ts",
  "",
].join("\n");

/** Loaded inside the tests, so a base without `deltaLines` fails by assertion, not by a load error. */
async function linesOf(diff: string): Promise<Map<string, Set<number>>> {
  const mod = await import("../../../src/gates/review/change.ts").catch(() => null);
  expect(mod?.deltaLines).toBeDefined();
  return mod?.deltaLines(diff) ?? new Map();
}

const f = (over: Partial<StoredFinding> = {}): StoredFinding => ({
  id: "F1",
  severity: "blocker",
  file: "src/a.ts",
  line: 4,
  problem: "p",
  fix: "f",
  criterion_ref: "C1",
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: null,
  also: [],
  disposition: "blocking",
  ...over,
});

const run = async (finding: StoredFinding, prior: PriorFinding[] = [], paths = ["src/a.ts"]) =>
  settle({
    card: "A-1",
    round: 2,
    findings: [finding],
    decided: [],
    criteria: [{ id: "C1", text: "one" }],
    prior,
    changedPaths: paths,
    delta: { lines: await linesOf(DIFF) },
  });

describe("deltaLines", () => {
  test("holds the added lines, the two lines at a pure deletion, and none for a delete or rename", async () => {
    const lines = await linesOf(DIFF);
    expect([...(lines.get("src/a.ts") ?? [])].sort((a, b) => a - b)).toEqual([4, 5, 21, 22]);
    expect([...(lines.get("src/old.ts") ?? [])]).toEqual([]);
    expect([...(lines.get("src/r2.ts") ?? [])]).toEqual([]);
  });
});

describe("settle in a delta review", () => {
  test("a new blocker on a line the delta adds blocks", async () => {
    const s = await run(f({ line: 5 }));
    expect(s.verdict).toBe("FAIL");
    expect(s.events.map((e) => e.kind)).not.toContain("review.finding-outside-delta");
  });

  test("a new blocker on an unchanged line, even near a changed one, is parked", async () => {
    const s = await run(f({ line: 7 }));
    expect(s.verdict).toBe("PASS");
    expect(s.findings[0]?.disposition).toBe("parked");
    expect(s.events.map((e) => e.kind)).toContain("review.finding-outside-delta");
  });

  test("an also entry on a delta line blocks", async () => {
    const s = await run(f({ line: 99, also: [{ file: "src/a.ts", line: 4 }] }));
    expect(s.verdict).toBe("FAIL");
  });

  test("both lines of a pure deletion block", async () => {
    expect((await run(f({ line: 21 }))).verdict).toBe("FAIL");
    expect((await run(f({ line: 22 }))).verdict).toBe("FAIL");
    expect((await run(f({ line: 23 }))).verdict).toBe("PASS");
  });

  test("a finding with prior_ref on an open prior finding blocks at any line", async () => {
    const prior: PriorFinding = {
      ...f({ id: "F1", line: 50 }),
      status: "open",
      first_round: 1,
      rounds: [1],
      row_id: 1,
      first_places: [],
      widened_count: 0,
      waiver: null,
      reply: null,
    };
    const s = await run(f({ line: 50, prior_ref: "F1" }), [prior]);
    expect(s.verdict).toBe("FAIL");
  });

  test("caused_by_fix on a file outside the delta is ignored", async () => {
    const s = await run(f({ file: "src/z.ts", line: 1, caused_by_fix: true }));
    expect(s.events.map((e) => e.kind)).toContain("review.claim-ignored");
    expect(s.findings[0]?.caused_by_fix).toBe(false);
  });

  test("with an empty delta every new blocker is parked", () => {
    const s = settle({
      card: "A-1",
      round: 2,
      findings: [f()],
      decided: [],
      criteria: [{ id: "C1", text: "one" }],
      prior: [],
      changedPaths: [],
      delta: { lines: new Map() },
    });
    expect(s.verdict).toBe("PASS");
  });
});

describe("the prompt of a delta review", () => {
  const input = {
    card: { id: "A-1", title: "t", description: "d" },
    verify: null,
    round: 2,
    checkingFixes: true,
    criteria: [],
    decided: [],
    prior: [],
  };
  const full = {
    baseCommit: "BASECOMMIT",
    headCommit: "h",
    headTree: "t",
    diff: "FULLDIFF",
    files: [],
    omitted: [],
  };

  test("holds the delta diff under the title of the delta base tree", () => {
    const lines = new Map<string, Set<number>>();
    const change = {
      ...full,
      diff: "",
      delta: { base: "OLDTREE", diff: "DELTADIFF", paths: [], lines },
    };
    const prompt = buildPrompt({ ...input, change });
    expect(prompt).toContain("## Diff (reviewed tree OLDTREE to HEAD)");
    expect(prompt).toContain("DELTADIFF");
    expect(prompt).not.toContain("BASECOMMIT");
    expect(prompt).toContain('"delta_review": true');
    expect(prompt).toContain('"delta_base": "OLDTREE"');
  });

  test("a full review holds the branch diff and delta_review false", () => {
    const prompt = buildPrompt({ ...input, change: full });
    expect(prompt).toContain("## Diff (base BASECOMMIT to HEAD)");
    expect(prompt).toContain('"delta_review": false');
    expect(prompt).toContain('"delta_base": null');
  });
});

describe("the files a delta review inlines for prior findings", () => {
  const prior = (id: string, status: PriorFinding["status"], over: Partial<PriorFinding>) =>
    ({
      ...f({ id }),
      status,
      first_round: 1,
      rounds: [1],
      row_id: 1,
      first_places: [],
      widened_count: 0,
      waiver: null,
      reply: null,
      ...over,
    }) satisfies PriorFinding;

  test("an also file of a fixed finding is cited; a withdrawn finding's files are not", async () => {
    const mod = await import("../../../src/gates/review/lineage.ts");
    expect(mod.citedFiles).toBeDefined();
    const cited = mod.citedFiles?.([
      prior("F1", "fixed", { file: "src/x.ts", also: [{ file: "src/also.ts", line: 3 }] }),
      prior("F2", "withdrawn", { file: "src/w.ts" }),
      prior("F3", "parked", { file: "src/p.ts" }),
      prior("F4", "open", { file: "src/o.ts" }),
      prior("F5", "decided", { file: "src/d.ts" }),
    ]);
    expect(cited).toEqual(["src/x.ts", "src/also.ts", "src/p.ts", "src/o.ts"]);
  });
});
