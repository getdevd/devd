import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { readChange } from "../../../src/gates/review/change.ts";
import { runReview } from "../../../src/gates/review/gate.ts";
import { scopeOf } from "../../../src/tick/scope.ts";
import { budget } from "../../helpers/budget.ts";
import { realDeps } from "../../helpers/env.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { storeVerify } from "../../helpers/ship-repo.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The longest test (four reviews) runs about 110 git children one after another.
setDefaultTimeout(budget({ git: 150 }));

const CARD = "A-1";
const SUM = "export const add = (a: number, b: number): number => a + b;\n";
const REASON = "Extra-file: src/helper.ts - add() calls the helper";
const USAGE = { input_tokens: 9, cache_read_tokens: 1, cache_creation_tokens: 0, output_tokens: 2 };

/** A card whose file list is `files` (one Decided entry each). */
const cardText = (files: readonly string[] = ["src/sum.ts"]) =>
  [
    "add() returns the sum.",
    "",
    "## Decided",
    "",
    ...files.map((f, i) => `D${i + 1} | scope: ${f} | topic: file | reason: the card changes it`),
    "",
    "## Acceptance criteria",
    "C1 | kind: pre-merge | assert: add returns the sum",
    "",
  ].join("\n");

const finding = (file: string, over: Record<string, unknown> = {}) => ({
  severity: "major",
  file,
  line: 1,
  problem: "the edit serves no criterion",
  fix: "remove it",
  criterion_ref: null,
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: null,
  also: [],
  ...over,
});

type Answer = { verdict: "PASS" | "FAIL"; findings: unknown[] };
const PASS: Answer = { verdict: "PASS", findings: [] };

/** A scratch repo on branch `work`, a store, and a stand-in reviewer that gives `answer`. */
async function scene(base: Record<string, string> = {}, description = cardText()) {
  const repo = await GitRepo.create({ "src/sum.ts": "export {};\n", ...base });
  await repo.git(["checkout", "-q", "-b", "work"]);
  const opened = Store.open(":memory:", new FakeClock(1_000));
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  let answer: Answer = PASS;
  const reviewer = new FakeReviewer(() => ok({ message: JSON.stringify(answer), usage: USAGE }));
  const clock = new FakeClock(1_000);
  const ids = async () => {
    const read = await readChange(repo.dir, "main", realDeps({}));
    if (!read.ok) throw new Error("read");
    return { base: read.value.baseCommit, tree: read.value.headTree };
  };
  /** Commits `files`, then stores a PASS verify result for the new tree. */
  const commit = async (files: Record<string, string>, message: string) => {
    for (const [path, text] of Object.entries(files)) repo.write(path, text);
    await repo.commitAll(message);
    storeVerify(store, CARD, await ids(), true, ["static"]);
  };
  const review = async () => {
    const res = await runReview(
      { card: CARD, repo: repo.dir, baseBranch: "main" },
      {
        store,
        clock,
        logger: new MemoryLogger(clock),
        reviewer,
        verifyResults: { find: () => null },
        lockDir: tempDir(),
        readCard: async () => ok({ id: CARD, title: "Make add() add", description }),
      },
    );
    if (!res.ok) throw new Error(`review error: ${res.error.kind}`);
    return res.value;
  };
  /** Stores a PASS row for the tree now at HEAD, so the next review is a later round. */
  const seedRow = async (round: number) => {
    const { base, tree } = await ids();
    store.recordReviewVerdict({
      card_id: CARD,
      base_commit: base,
      head_tree: tree,
      round,
      verdict: "PASS",
      findings: "[]",
    });
  };
  return {
    repo,
    store,
    reviewer,
    commit,
    review,
    seedRow,
    answer: (a: Answer) => {
      answer = a;
    },
  };
}

type Scene = Awaited<ReturnType<typeof scene>>;

const refusedKind = (outcome: Awaited<ReturnType<Scene["review"]>>) =>
  outcome.kind === "refused" ? outcome.refusal : null;

describe("an extra file with a reason", () => {
  test("reaches the reviewer with its path and reason, and the review passes", async () => {
    const t = await scene();
    await t.commit(
      { "src/sum.ts": SUM, "src/helper.ts": "export {};\n" },
      `Add the sum\n\n${REASON}`,
    );
    const out = await t.review();
    expect(out.kind === "verdict" && out.verdict.verdict).toBe("PASS");
    expect(t.reviewer.prompts.length).toBe(1);
    const prompt = t.reviewer.prompts[0] ?? "";
    expect(prompt).toContain('"path": "src/helper.ts"');
    expect(prompt).toContain('"reason": "add() calls the helper"');
    expect(prompt).toContain("Extra files.");
    const logged = t.store.eventsOfKind("review.call").map((e) => e.data);
    expect(logged[0]?.extra_files).toEqual([
      { path: "src/helper.ts", reason: "add() calls the helper" },
    ]);
  });

  test("a change with no extra file gives a prompt with no extra-file text", async () => {
    const t = await scene(
      { "src/guard.ts": "export {};\n" },
      cardText(["src/sum.ts", "src/guard.ts"]),
    );
    // The protected file passes because a Decided scope names it.
    await t.commit({ "src/sum.ts": SUM, "src/guard.ts": "export const g = 1;\n" }, "Add the sum");
    const out = await t.review();
    expect(out.kind).toBe("verdict");
    const prompt = t.reviewer.prompts[0] ?? "";
    expect(prompt).not.toContain("extra_files");
    expect(prompt).not.toContain("Extra files.");
  });
});

describe("a refused extra file", () => {
  test("no line, then an empty reason: the reviewer is not called and no round is used", async () => {
    const t = await scene();
    await t.commit({ "src/sum.ts": SUM, "src/helper.ts": "export {};\n" }, "Add the sum");
    const none = refusedKind(await t.review());
    expect(none).toEqual({ kind: "extra-file-no-reason", files: ["src/helper.ts"] });
    await t.commit({ "src/sum.ts": `${SUM}// 1\n` }, "Try\n\nExtra-file: src/helper.ts -");
    const empty = refusedKind(await t.review());
    expect(empty?.kind).toBe("extra-file-no-reason");
    expect(t.reviewer.prompts).toEqual([]);
    expect(t.store.reviewBudget(CARD).rounds_used).toBe(0);
    expect(t.store.reviewVerdictsForCard(CARD)).toEqual([]);
    // With the line the same branch is reviewed, as round 1.
    await t.commit({ "src/sum.ts": `${SUM}// 2\n` }, `Fix\n\n${REASON}`);
    const out = await t.review();
    expect(out.kind === "verdict" && out.round).toBe(1);
  });

  const PROTECTED = [
    "src/sessions/guard.ts",
    "src/hooks/pre-edit.ts",
    "src/gates/gate.ts",
    "config/permissions.json",
    "src/secrets.ts",
    "terraform/prod.tfvars",
    ".env.production",
  ];

  test("a protected file is refused even with a reason", async () => {
    const t = await scene();
    const files = Object.fromEntries(PROTECTED.map((p) => [p, "x\n"]));
    const lines = PROTECTED.map((p) => `Extra-file: ${p} - the card needs it`).join("\n");
    await t.commit({ "src/sum.ts": SUM, ...files }, `Add\n\n${lines}`);
    const refusal = refusedKind(await t.review());
    expect(refusal?.kind).toBe("extra-file-protected");
    const named = refusal !== null && "files" in refusal ? refusal.files : [];
    expect([...named].sort()).toEqual([...PROTECTED].sort());
    expect(t.reviewer.prompts).toEqual([]);
    expect(t.store.reviewBudget(CARD).rounds_used).toBe(0);
  });

  test("a rename of a protected file to an unprotected name is refused", async () => {
    const t = await scene({ "src/sessions/guard.ts": "export const guard = 1;\n" });
    await t.repo.git(["mv", "src/sessions/guard.ts", "src/sessions/checker.ts"]);
    await t.commit(
      { "src/sum.ts": SUM },
      "Rename the file\n\nExtra-file: src/sessions/checker.ts - a new name\nExtra-file: src/sessions/guard.ts - the old name",
    );
    const refusal = refusedKind(await t.review());
    expect(refusal).toEqual({ kind: "extra-file-protected", files: ["src/sessions/guard.ts"] });
  });

  test("the same protected file passes when a Decided scope names it", async () => {
    const t = await scene(
      { "src/sessions/guard.ts": "export const guard = 1;\n" },
      cardText(["src/sum.ts", "src/sessions/guard.ts"]),
    );
    await t.repo.git(["mv", "src/sessions/guard.ts", "src/sessions/checker.ts"]);
    await t.commit(
      { "src/sum.ts": SUM },
      "Rename the file\n\nExtra-file: src/sessions/checker.ts - a new name",
    );
    const out = await t.review();
    expect(out.kind).toBe("verdict");
  });

  test("the list of protected paths", async () => {
    // Loaded here so that a base without the module fails by assertion and not at import.
    const { isProtected } = await import("../../../src/core/extra-files.ts").catch(() => ({
      isProtected: (_path: string, _keys?: readonly string[]) => false,
    }));
    for (const p of PROTECTED) expect(isProtected(p)).toBe(true);
    expect(isProtected("src/core/extra-files.ts")).toBe(true);
    expect(isProtected("src/ship/ship.ts")).toBe(true);
    expect(isProtected("app/src/verify/x.ts", ["app"])).toBe(true);
    expect(isProtected("app/src/verify/x.ts")).toBe(false);
    expect(isProtected("app/src/ship/x.ts", ["app"])).toBe(true);
    expect(isProtected("test/unit/gates/gate.test.ts")).toBe(false);
    expect(isProtected("src/helper.ts")).toBe(false);
    expect(isProtected("secrets-app/src/helper.ts", ["secrets-app"])).toBe(false);
  });
});

describe("a reviewer that finds an extra file not needed", () => {
  const notNeeded = (over: Record<string, unknown> = {}): Answer => ({
    verdict: "FAIL",
    findings: [finding("src/helper.ts", { unrequested_edit: true, ...over })],
  });

  test("gives FAIL in round 1, and in round 3 and 4 of a delta review", async () => {
    const t = await scene();
    await t.commit(
      { "src/sum.ts": SUM, "src/helper.ts": "export const HELPER_MARK = 1;\n" },
      `Add the sum\n\n${REASON}`,
    );
    t.answer(notNeeded());
    const first = await t.review();
    expect(first.kind === "verdict" && [first.round, first.verdict.verdict]).toEqual([1, "FAIL"]);
    // A stored row makes the next review round 3; its new lines leave helper.ts out.
    await t.seedRow(2);
    await t.commit({ "src/sum.ts": `${SUM}// 3\n` }, "Round three");
    const third = await t.review();
    expect(third.kind === "verdict" && [third.round, third.verdict.verdict]).toEqual([3, "FAIL"]);
    expect(t.store.eventsOfKind("review.call").at(-1)?.data.delta).toBe(true);
    // The reviewer of a delta can read the extra file that the delta does not touch.
    expect(t.reviewer.prompts.at(-1)).toContain("HELPER_MARK");
    await t.commit({ "src/sum.ts": `${SUM}// 4\n` }, "Round four");
    const fourth = await t.review();
    expect(fourth.kind === "verdict" && [fourth.round, fourth.verdict.verdict]).toEqual([
      4,
      "FAIL",
    ]);
    const rows = t.store.reviewVerdictsForCard(CARD);
    expect(JSON.parse(rows.at(-1)?.findings ?? "[]")[0]).toMatchObject({
      file: "src/helper.ts",
      unrequested_edit: true,
      disposition: "blocking",
    });
  });

  test("a new finding of another kind in round 3 is still parked", async () => {
    const t = await scene();
    await t.commit(
      { "src/sum.ts": SUM, "src/helper.ts": "export {};\n" },
      `Add the sum\n\n${REASON}`,
    );
    await t.seedRow(1);
    await t.seedRow(2);
    await t.commit({ "src/sum.ts": `${SUM}// 3\n` }, "Round three");
    t.answer({ verdict: "FAIL", findings: [finding("src/sum.ts", { line: 2 })] });
    const out = await t.review();
    expect(out.kind === "verdict" && [out.round, out.verdict.verdict]).toEqual([3, "PASS"]);
    const rows = t.store.reviewVerdictsForCard(CARD);
    expect(JSON.parse(rows.at(-1)?.findings ?? "[]")[0]?.disposition).toBe("parked");
  });
});

describe("the review cap hold", () => {
  test("names a file with no reason and a protected file, not a file with a stored reason", async () => {
    const t = await scene();
    await t.commit(
      { "src/sum.ts": SUM, "src/helper.ts": "export {};\n" },
      `Add the sum\n\n${REASON}`,
    );
    await t.review();
    t.store.appendEvent("review.call", {
      card: CARD,
      extra_files: [{ path: "src/sessions/guard.ts", reason: "the card needs it" }],
    });
    const paths = ["src/sum.ts", "src/helper.ts", "src/sessions/guard.ts", "src/other.ts"];
    const held = scopeOf(t.store, CARD, paths, cardText(), false, true);
    expect(held).toEqual(["src/sessions/guard.ts", "src/other.ts"]);
  });
});

describe("the role text of the Engineer", () => {
  test("adds the Extra-file line without asking, and asks for a safety check", () => {
    const role = readFileSync(join(REPO_ROOT, "roles/engineer.md"), "utf8");
    expect(role).toContain("`Extra-file: <path> - <why>`");
    expect(role).toContain(
      "and go on; for a safety check, a secret or a production setting, first run `devd stuck",
    );
    expect(role).not.toContain("is needed, stop and ask");
  });
});
