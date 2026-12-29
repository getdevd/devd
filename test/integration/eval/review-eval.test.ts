/**
 * The review eval end to end: real `devd review` rounds on a real repo, then `devd eval
 * review-extract`, `devd eval review` and `devd eval review-plant` on what they left. A fake
 * tracker holds the card text and a fake reviewer answers and records each prompt.
 */
import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { type CliDeps, EXIT_OK, EXIT_USAGE } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { CardId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import {
  caseText,
  loadReviewCases,
  type ReviewCase,
  reviewRecords,
} from "../../../src/eval/review.ts";
import type { ReviewerFactory } from "../../../src/gates/review/reviewer.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { budget } from "../../helpers/budget.ts";
import { exec } from "../../helpers/cli.ts";
import { codexLogin, writeEvalConfig } from "../../helpers/eval-guard.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The worst test makes two reviews, a reply, an extract and two eval trials: about 60 git
// children in a row.
setDefaultTimeout(budget({ git: 60 }));

/** The longest one run of the fixture's own bun tests may take. */
const CHILD_MS = 60_000;

const CARD = "A-1";
const REVIEW_MODEL = "claude-opus-5-5";
const config = {
  connections: {
    one: {
      kind: "linear",
      workspace: "personal",
      team: "A",
      api_key_env: "DEVD_TEST_KEY_ONE",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "/r/example-handle2/one", connection: "one" } },
  // A paid eval needs an exact claude model with a price row.
  review_model: REVIEW_MODEL,
};
const TEXT =
  "add() returns the sum.\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: add sums\n";

/** A reviewer finding as the model writes it. */
const said = (over: object = {}) => ({
  severity: "major",
  file: "src/sum.ts",
  line: 1,
  problem: "it does not add",
  fix: "add",
  criterion_ref: "C1",
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: null,
  also: [],
  ...over,
});
const answer = (verdict: "PASS" | "FAIL", findings: object[]) =>
  ok({ message: JSON.stringify({ verdict, findings }), usage: null });

/**
 * The fake's calls as a claude call reports them: with a cost of 0 unless the reply has its own.
 * A call with no cost is charged the whole budget, and the run stops.
 */
function costed(factory: ReviewerFactory): ReviewerFactory {
  return (d) => {
    const inner = factory(d);
    return {
      get model() {
        return inner.model;
      },
      get readsCheckout() {
        return inner.readsCheckout;
      },
      async review(prompt, options) {
        // The real reviewer applies the guard's shape to its own claude or codex arguments.
        options?.shape?.args(["-p", "--tools", "Read"]);
        const res = await inner.review(prompt, options);
        return res.ok ? ok({ cost_usd: 0, ...res.value }) : err({ cost_usd: 0, ...res.error });
      },
    };
  };
}

async function setup() {
  const home = tempDir("devd-review-eval-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  writeEvalConfig(home, REVIEW_MODEL);
  const dbPath = join(home, ".devd", "devd.db");
  const tracker = new FakeTracker([
    { id: "todo", name: "Todo" },
    { id: "review", name: "In Review" },
  ]);
  tracker.put(CARD, "Todo", "Make add() add", TEXT);
  const { factory } = fakeFactory({ one: tracker });
  const repo = await GitRepo.create(
    { "src/sum.ts": "export const add = () => 0;\n" },
    join(tempDir("devd-review-eval-repo-"), "one"),
  );
  await repo.git(["checkout", "-q", "-b", "work"]);
  repo.write("src/sum.ts", "export const add = (a: number, b: number) => a - b;\n");
  await repo.commitAll("implement add");
  const clock = new SupervisedClock(1_000);
  const reviewer = new FakeReviewer(() => answer("PASS", []));
  /** What the fake `codex login status` says. */
  const login = { status: "Logged in using ChatGPT" };
  const deps = (out: string[], errs: string[]): CliDeps => ({
    clock,
    env: { HOME: home, DEVD_TEST_KEY_ONE: "sentinel-value-one" },
    cwd: repo.dir,
    out: (t) => out.push(t),
    err: (t) => errs.push(t),
    which: () => null,
    tracker: factory,
    reviewer: costed(reviewer.factory()),
    evalCodex: (req) => codexLogin(login.status)(req),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("these tests never start a session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("these tests never ship");
    },
    readStdin: async () => "",
  });
  async function cli(argv: readonly string[]) {
    const out: string[] = [];
    const errs: string[] = [];
    clock.advance(1);
    const code = await main(argv, deps(out, errs));
    return { code, out: out.join(""), err: errs.join("") };
  }
  function withStore<T>(fn: (s: Store) => T): T {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return fn(opened.value);
    } finally {
      opened.value.close();
    }
  }
  async function verified() {
    const base = await repo.git(["merge-base", "main", "HEAD"]);
    const tree = await repo.git(["rev-parse", "HEAD^{tree}"]);
    const result = VerifyResult.parse({
      card_id: CARD,
      base_commit: base,
      head_commit: base,
      tree_id: tree,
      passed: true,
      error_code: null,
      detail: null,
      class: "fix_check",
      reason: null,
      fix_check: null,
      base_outcomes: null,
      head_outcomes: null,
      attempt: 1,
      duration_ms: 10,
      verified_at: 500,
    });
    withStore((s) =>
      s.putVerification(
        {
          card_id: CardId.parse(CARD),
          base_commit: base,
          tree_id: tree,
          passed: true,
          verified_at: 500,
          result,
        },
        "static",
      ),
    );
  }
  /** Raw SQL on the store, for rows a test seeds directly. */
  function sql(text: string, ...args: (string | number | null)[]) {
    const db = new Database(dbPath);
    try {
      db.query(text).run(...args);
    } finally {
      db.close();
    }
  }
  return { home, dbPath, repo, reviewer, clock, login, cli, withStore, verified, sql };
}

type World = Awaited<ReturnType<typeof setup>>;

/**
 * Round 1 fails on a criterion, the Engineer fixes it and replies, round 2 passes with a minor
 * finding on the delta. The card lands at round 2's tree with a PASS post-merge verdict.
 */
async function landedCard(w: World) {
  await w.verified();
  w.reviewer.respond = () => answer("FAIL", [said()]);
  const r1 = await w.cli(["review", "--card", CARD, "--repo", w.repo.dir]);
  expect(r1.err).toBe("");
  const first = w.withStore((s) => s.reviewVerdictsForCard(CARD));
  expect(first.map((r) => r.verdict)).toEqual(["FAIL"]);
  const id = JSON.parse(first[0]?.findings ?? "[]")[0]?.id;
  w.repo.write("src/sum.ts", "export const add = (a: number, b: number) => a + b;\n");
  await w.repo.commitAll("fix add");
  const fix = await w.repo.git(["rev-parse", "HEAD"]);
  const reply = await w.cli([
    "review",
    "reply",
    "--card",
    CARD,
    "--repo",
    w.repo.dir,
    "--finding",
    id,
    "--fixed",
    fix,
  ]);
  expect(reply.code).toBe(EXIT_OK);
  await w.verified();
  w.reviewer.respond = () =>
    answer("PASS", [said({ severity: "minor", criterion_ref: null, problem: "name it sum" })]);
  const r2 = await w.cli(["review", "--card", CARD, "--repo", w.repo.dir]);
  expect(r2.err).toBe("");
  const rows = w.withStore((s) => s.reviewVerdictsForCard(CARD));
  expect(rows.map((r) => [r.round, r.verdict])).toEqual([
    [1, "FAIL"],
    [2, "PASS"],
  ]);
  w.sql(
    "INSERT INTO cards (card_id, repo) VALUES (?, ?)",
    CARD,
    `example-handle2/${basename(w.repo.dir)}`,
  );
  w.sql("INSERT INTO ship_landings (card_id, commit_sha, at) VALUES (?, ?, ?)", CARD, fix, 9_000);
  w.sql(
    "INSERT INTO pmv_verdicts (card_id, commit_sha, verdict, criteria, at) VALUES (?, ?, 'PASS', '[]', ?)",
    CARD,
    fix,
    9_001,
  );
  return { rows, round2Prompt: w.reviewer.prompts[1] ?? "" };
}

const ARBITER_PROMPT = "You are the arbiter";

/**
 * The finding is answered in two rounds and raised a third time, so `devd review` asks the
 * arbiter, which closes it: round 3 passes. The card lands at round 3's tree.
 */
async function arbitratedCard(w: World) {
  await w.verified();
  const latestId = () =>
    JSON.parse(w.withStore((s) => s.reviewVerdictsForCard(CARD)).at(-1)?.findings ?? "[]")[0]?.id;
  const reply = async (...flags: string[]) => {
    const r = await w.cli([
      "review",
      "reply",
      "--card",
      CARD,
      "--repo",
      w.repo.dir,
      "--finding",
      latestId(),
      ...flags,
    ]);
    expect(r.code).toBe(EXIT_OK);
  };
  const review = async () => {
    const r = await w.cli(["review", "--card", CARD, "--repo", w.repo.dir]);
    expect(r.err).toBe("");
  };
  w.reviewer.respond = () => answer("FAIL", [said()]);
  await review();
  const id = latestId();
  w.repo.write("src/sum.ts", "export const add = (a: number, b: number) => a + b + 0;\n");
  await w.repo.commitAll("fix add");
  await reply("--fixed", await w.repo.git(["rev-parse", "HEAD"]));
  await w.verified();
  w.reviewer.respond = () => answer("FAIL", [said({ prior_ref: id })]);
  await review();
  await reply("--disputed", "the sum is right");
  w.repo.write("src/sum.ts", "export const add = (a: number, b: number) => a + b;\n");
  await w.repo.commitAll("tidy add");
  const landed = await w.repo.git(["rev-parse", "HEAD"]);
  await w.verified();
  w.reviewer.respond = (prompt) =>
    prompt.startsWith(ARBITER_PROMPT)
      ? ok({ message: JSON.stringify({ holds: false, reason: "the sum is right" }), usage: null })
      : answer("FAIL", [said({ prior_ref: id })]);
  await review();
  const rows = w.withStore((s) => s.reviewVerdictsForCard(CARD));
  expect(rows.map((r) => [r.round, r.verdict])).toEqual([
    [1, "FAIL"],
    [2, "FAIL"],
    [3, "PASS"],
  ]);
  w.sql(
    "INSERT INTO cards (card_id, repo) VALUES (?, ?)",
    CARD,
    `example-handle2/${basename(w.repo.dir)}`,
  );
  w.sql(
    "INSERT INTO ship_landings (card_id, commit_sha, at) VALUES (?, ?, ?)",
    CARD,
    landed,
    9_000,
  );
  w.sql(
    "INSERT INTO pmv_verdicts (card_id, commit_sha, verdict, criteria, at) VALUES (?, ?, 'PASS', '[]', ?)",
    CARD,
    landed,
    9_001,
  );
  const arbiterPrompts = w.reviewer.prompts.filter((p) => p.startsWith(ARBITER_PROMPT));
  expect(arbiterPrompts).toHaveLength(1);
  return { round3: rows[2], arbiterPrompt: arbiterPrompts[0] ?? "" };
}

/** Every row of every table of the store, and the refs, status and objects of the repo. */
async function snapshot(w: World): Promise<string> {
  const db = new Database(w.dbPath, { readonly: true });
  const tables = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((r) => JSON.stringify(r));
  const rows = tables.map((t) => {
    const name = JSON.parse(t).name;
    return JSON.stringify(db.query(`SELECT * FROM "${name}" ORDER BY rowid`).all());
  });
  db.close();
  const refs = await w.repo.git(["for-each-ref"]);
  const status = await w.repo.git(["status", "--porcelain"]);
  const objects = await w.repo.git(["count-objects", "-v"]);
  return JSON.stringify({ tables, rows, refs, status, objects });
}

async function extract(w: World, out: string, ...flags: string[]) {
  return w.cli([
    "eval",
    "review-extract",
    "--repo",
    w.repo.dir,
    "--out",
    out,
    "--db",
    w.dbPath,
    ...flags,
  ]);
}

describe("devd eval review on a landed card", () => {
  test("the fix-round trial sends round 2's prompt byte for byte and gets its verdict; nothing is written to the store or repo", async () => {
    const w = await setup();
    const { rows, round2Prompt } = await landedCard(w);
    const before = await snapshot(w);
    const cases = join(tempDir("devd-review-eval-cases-"), "set");
    const ex = await extract(w, cases);
    expect(ex.code).toBe(EXIT_OK);
    expect(ex.out).toContain("wrote 1 clean and 1 fix-round cases");
    const set = loadReviewCases(cases);
    if (!set.ok) throw new Error(set.error);
    const fixCase = set.value.cases.find((c) => c.kind === "fix-round");
    expect(fixCase?.restore.review_verdicts).toHaveLength(1);
    expect(fixCase?.restore.finding_replies).toHaveLength(1);
    const out = join(tempDir("devd-review-eval-out-"), "new.jsonl");
    const prompts = w.reviewer.prompts.length;
    const run = await w.cli([
      "eval",
      "review",
      "--cases",
      cases,
      "--arm",
      "new",
      "--out",
      out,
      "--repeat",
      "1",
    ]);
    expect(run.err).toBe("eval cost: 0.00 USD of 1.00 USD; 2 trials; stopped: none\n");
    expect(run.code).toBe(EXIT_OK);
    const sent = w.reviewer.prompts.slice(prompts);
    expect(sent).toHaveLength(2);
    // The two trials run at once, so their calls come in either order; the clean case's
    // prompt has no prior findings and no delta, so only the fix-round trial can send this one.
    expect(sent.filter((p) => p === round2Prompt)).toHaveLength(1);
    const records = reviewRecords(readFileSync(out, "utf8"));
    if (!records.ok) throw new Error(records.error);
    const fixRecord = records.value.find((r) => r.kind === "fix-round");
    const round2 = JSON.parse(rows[1]?.findings ?? "[]");
    expect(fixRecord?.outcome).toBe("PASS");
    // The record copies the review.call's tool uses: none for a reviewer with no tools.
    expect(fixRecord?.tool_calls).toBe(0);
    expect(
      fixRecord?.findings.map((f) => [
        f.id,
        f.severity,
        f.file,
        f.line,
        f.disposition,
        f.prior_ref,
      ]),
    ).toEqual(
      round2.map(
        (f: {
          id: string;
          severity: string;
          file: string;
          line: number;
          disposition: string;
          prior_ref: string | null;
        }) => [f.id, f.severity, f.file, f.line, f.disposition, f.prior_ref],
      ),
    );
    expect(fixRecord?.findings).toHaveLength(1);
    expect(await snapshot(w)).toBe(before);
  });

  test("settle runs: a new major with no criterion is parked and passes; one on a criterion blocks and fails", async () => {
    const w = await setup();
    await landedCard(w);
    const cases = join(tempDir("devd-review-eval-cases-"), "set");
    expect((await extract(w, cases, "--fix-rounds", "1")).code).toBe(EXIT_OK);
    const clean = join(tempDir("devd-review-eval-clean-"), "set");
    mkdirSync(clean);
    for (const name of readdirSync(cases).filter((n) => n.startsWith("clean-"))) {
      mkdirSync(join(clean, name));
      writeFileSync(join(clean, name, "case.json"), readFileSync(join(cases, name, "case.json")));
    }
    const dir = tempDir("devd-review-eval-out-");
    w.reviewer.respond = () => answer("FAIL", [said({ criterion_ref: null })]);
    const parked = await w.cli([
      "eval",
      "review",
      "--cases",
      clean,
      "--arm",
      "old",
      "--out",
      join(dir, "a.jsonl"),
      "--repeat",
      "1",
    ]);
    expect(parked.code).toBe(EXIT_OK);
    w.reviewer.respond = () => answer("PASS", [said()]);
    const blocked = await w.cli([
      "eval",
      "review",
      "--cases",
      clean,
      "--arm",
      "new",
      "--out",
      join(dir, "b.jsonl"),
      "--repeat",
      "1",
    ]);
    expect(blocked.code).toBe(EXIT_OK);
    const one = (file: string) => {
      const r = reviewRecords(readFileSync(join(dir, file), "utf8"));
      if (!r.ok) throw new Error(r.error);
      return r.value[0];
    };
    expect(one("a.jsonl")).toMatchObject({
      outcome: "PASS",
      findings: [{ disposition: "parked" }],
    });
    expect(one("b.jsonl")).toMatchObject({
      outcome: "FAIL",
      findings: [{ disposition: "blocking" }],
    });
  });

  test("a failed trial is run again on the same --out; finished trials are kept; another arm is refused", async () => {
    const w = await setup();
    await landedCard(w);
    const cases = join(tempDir("devd-review-eval-cases-"), "set");
    expect((await extract(w, cases)).code).toBe(EXIT_OK);
    const out = join(tempDir("devd-review-eval-out-"), "old.jsonl");
    let calls = 0;
    w.reviewer.respond = () => {
      calls++;
      return calls === 3
        ? err({ kind: "process-failed", detail: "fake crash", usage: null })
        : answer("PASS", []);
    };
    const run = (...flags: string[]) =>
      w.cli(["eval", "review", "--cases", cases, "--arm", "old", "--out", out, ...flags]);
    const first = await run();
    expect(first.code).toBe(1);
    expect(first.err).toContain("1 trials failed");
    const kept = reviewRecords(readFileSync(out, "utf8"));
    if (!kept.ok) throw new Error(kept.error);
    expect(kept.value.map((r) => [r.case.slice(0, 5), r.trial, r.outcome])).toEqual([
      ["clean", 1, "PASS"],
      ["clean", 2, "PASS"],
      ["clean", 3, "error"],
      ["fix-A", 1, "PASS"],
      ["fix-A", 2, "PASS"],
      ["fix-A", 3, "PASS"],
    ]);
    const second = await run("--repeat", "4");
    expect(second.code).toBe(EXIT_OK);
    expect(calls).toBe(9);
    const all = reviewRecords(readFileSync(out, "utf8"));
    if (!all.ok) throw new Error(all.error);
    expect(all.value.map((r) => [r.case.slice(0, 5), r.trial, r.outcome])).toEqual([
      ["clean", 1, "PASS"],
      ["clean", 2, "PASS"],
      ["clean", 3, "PASS"],
      ["clean", 4, "PASS"],
      ["fix-A", 1, "PASS"],
      ["fix-A", 2, "PASS"],
      ["fix-A", 3, "PASS"],
      ["fix-A", 4, "PASS"],
    ]);
    expect(readdirSync(join(out, "..")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    const other = await w.cli(["eval", "review", "--cases", cases, "--arm", "new", "--out", out]);
    expect(other.code).toBe(1);
    expect(other.err).toContain("whose arm is old, not new; use another --out");
    expect(calls).toBe(9);
  });
});

/** A review call's result, as the fake reviewer gives it. */
type Reply = ReturnType<FakeReviewer["respond"]>;

/** A review call that the rate limit refused. */
const rateLimited = (): Reply =>
  err({ kind: "process-failed", detail: "429 Too Many Requests", usage: null });

describe("devd eval review runs trials one at a time, each within its limit", () => {
  test("--jobs is refused; one call runs at a time; two runs write the same file; the default is 3 trials", async () => {
    const w = await setup();
    await landedCard(w);
    const cases = join(tempDir("devd-review-eval-cases-"), "set");
    expect((await extract(w, cases)).code).toBe(EXIT_OK);
    w.reviewer.respond = () => answer("PASS", []);
    const dir = tempDir("devd-review-eval-out-");
    const run = (out: string, ...flags: string[]) =>
      w.cli([
        "eval",
        "review",
        "--cases",
        cases,
        "--arm",
        "old",
        "--out",
        join(dir, out),
        ...flags,
      ]);
    const jobs = await run("jobs.jsonl", "--jobs", "2");
    expect(jobs.code).toBe(EXIT_USAGE);
    expect(jobs.err).toContain("usage: devd eval review");
    expect(existsSync(join(dir, "jobs.jsonl"))).toBe(false);
    expect((await run("one.jsonl")).code).toBe(EXIT_OK);
    // Each call holds for 300 ms of real time before it answers: longer than a trial's setup,
    // so a second trial started meanwhile would reach its own call while this one is open.
    const answerOf = w.reviewer.review.bind(w.reviewer);
    let open = 0;
    let most = 0;
    w.reviewer.review = async (prompt, options) => {
      open++;
      most = Math.max(most, open);
      await new Promise<void>((resolve) => w.clock.timer(300, resolve));
      open--;
      return answerOf(prompt, options);
    };
    const two = await run("two.jsonl");
    expect(two.code).toBe(EXIT_OK);
    expect(most).toBe(1);
    expect(two.err).toContain("eval cost: 0.00 USD of 1.00 USD; 6 trials; stopped: none");
    const one = readFileSync(join(dir, "one.jsonl"), "utf8");
    expect(readFileSync(join(dir, "two.jsonl"), "utf8")).toBe(one);
    const records = reviewRecords(one);
    if (!records.ok) throw new Error(records.error);
    expect(records.value.map((r) => [r.case.slice(0, 5), r.trial])).toEqual([
      ["clean", 1],
      ["clean", 2],
      ["clean", 3],
      ["fix-A", 1],
      ["fix-A", 2],
      ["fix-A", 3],
    ]);
    const gate = await w.cli([
      "eval",
      "review-gate",
      "--cases",
      cases,
      "--old",
      join(dir, "one.jsonl"),
      "--new",
      join(dir, "two.jsonl"),
    ]);
    // The set is too small to gate, but 3 trials is the gate's default as well.
    const report = JSON.parse(gate.out);
    expect(report.trials).toBe(3);
    expect(report.reasons).toContain("the clean set has 1 cases, fewer than 6");
    expect(report.reasons.filter((r: string) => r.includes("trial"))).toEqual([]);
  });

  test("a rate limit waits and calls again with the time left; a timeout is no-verdict unless a wait shortened it", async () => {
    const w = await setup();
    await landedCard(w);
    const all = join(tempDir("devd-review-eval-cases-"), "set");
    expect((await extract(w, all)).code).toBe(EXIT_OK);
    const cases = join(tempDir("devd-review-eval-clean-"), "set");
    for (const name of readdirSync(all).filter((n) => n.startsWith("clean-"))) {
      mkdirSync(join(cases, name), { recursive: true });
      writeFileSync(join(cases, name, "case.json"), readFileSync(join(all, name, "case.json")));
    }
    const dir = tempDir("devd-review-eval-out-");
    /** One trial whose calls are answered in turn by `replies`; its record and call limits. */
    const trial = async (out: string, replies: (() => Reply)[]) => {
      const from = w.reviewer.optionsGiven.length;
      let n = 0;
      w.reviewer.respond = () => {
        const reply = replies[Math.min(n, replies.length - 1)];
        n++;
        if (reply === undefined) throw new Error("no reply");
        return reply();
      };
      await w.cli([
        "eval",
        "review",
        "--cases",
        cases,
        "--arm",
        "old",
        "--out",
        join(dir, out),
        "--repeat",
        "1",
        "--trial-limit",
        "200",
      ]);
      const records = reviewRecords(readFileSync(join(dir, out), "utf8"));
      if (!records.ok) throw new Error(records.error);
      const limits = w.reviewer.optionsGiven.slice(from).map((o) => o?.timeoutMs);
      return { record: records.value[0], limits };
    };
    const twice = await trial("twice.jsonl", [
      () => {
        w.clock.advance(10_000);
        return rateLimited();
      },
      rateLimited,
      () => answer("PASS", []),
    ]);
    expect(twice.limits).toEqual([200_000, 175_000, 145_000]);
    expect(twice.record?.outcome).toBe("PASS");
    const always = await trial("always.jsonl", [rateLimited]);
    // Waits of 15, 30, 60 and 60 s leave 35 s, less than the next wait.
    expect(always.limits).toEqual([200_000, 185_000, 155_000, 95_000, 35_000]);
    expect(always.record?.outcome).toBe("error");
    expect(always.record?.error).toContain("rate limited 5 times, past the trial limit");
    const timedOut = (): Reply => err({ kind: "timed-out", detail: "fake timeout", usage: null });
    const plain = await trial("plain.jsonl", [timedOut]);
    expect(plain.record?.outcome).toBe("no-verdict");
    const shortened = await trial("shortened.jsonl", [rateLimited, timedOut]);
    expect(shortened.limits).toEqual([200_000, 185_000]);
    expect(shortened.record?.outcome).toBe("error");
    expect(shortened.record?.error).toContain("rate limited");
    // A wait that ends past the trial limit (the sleep overshoots) makes no further call.
    const sleep = w.clock.sleep.bind(w.clock);
    w.clock.sleep = (ms) => sleep(ms + 2_000);
    const overslept = await trial("overslept.jsonl", [
      () => {
        w.clock.advance(184_000);
        return rateLimited();
      },
      () => answer("PASS", []),
    ]);
    w.clock.sleep = sleep;
    expect(overslept.limits).toEqual([200_000]);
    expect(overslept.record?.outcome).toBe("error");
    expect(overslept.record?.error).toContain("rate limited 1 times, past the trial limit");
  });
});

describe("devd eval review and the arbiter", () => {
  test("a fix-round trial asks the production arbiter, as devd review did, and records its answer", async () => {
    const w = await setup();
    const { round3, arbiterPrompt } = await arbitratedCard(w);
    const stored = JSON.parse(round3?.findings ?? "[]");
    expect(stored).toMatchObject([{ disposition: "decided", arbiter: { holds: false } }]);
    const cases = join(tempDir("devd-review-eval-cases-"), "set");
    expect((await extract(w, cases)).code).toBe(EXIT_OK);
    const fixOnly = join(tempDir("devd-review-eval-fix-"), "set");
    for (const name of readdirSync(cases).filter((n) => n.startsWith("fix-"))) {
      mkdirSync(join(fixOnly, name), { recursive: true });
      writeFileSync(join(fixOnly, name, "case.json"), readFileSync(join(cases, name, "case.json")));
    }
    const prompts = w.reviewer.prompts.length;
    const tools = w.reviewer.toolsGiven.length;
    const out = join(tempDir("devd-review-eval-out-"), "new.jsonl");
    const run = await w.cli([
      "eval",
      "review",
      "--cases",
      fixOnly,
      "--arm",
      "new",
      "--out",
      out,
      "--repeat",
      "1",
    ]);
    expect(run.err).toBe("eval cost: 0.00 USD of 1.00 USD; 1 trials; stopped: none\n");
    expect(run.code).toBe(EXIT_OK);
    const sent = w.reviewer.prompts.slice(prompts).filter((p) => p.startsWith(ARBITER_PROMPT));
    expect(sent).toEqual([arbiterPrompt]);
    // The review runs on claude, so the arbiter is built on codex, as devd review builds it.
    expect(w.reviewer.toolsGiven.slice(tools)).toEqual(["claude", "codex"]);
    const records = reviewRecords(readFileSync(out, "utf8"));
    if (!records.ok) throw new Error(records.error);
    expect(records.value).toHaveLength(1);
    expect(records.value[0]?.outcome).toBe(round3?.verdict);
    expect(records.value[0]?.findings.map((f) => [f.id, f.disposition, f.arbiter])).toEqual(
      stored.map(
        (f: { id: string; disposition: string; arbiter: { holds: boolean; reason: string } }) => [
          f.id,
          f.disposition,
          { holds: f.arbiter.holds, reason: f.arbiter.reason },
        ],
      ),
    );
    // The arbiter call gets the trial's time left after the review call, and none is made
    // when the review call used the whole limit.
    const answerOf = w.reviewer.respond;
    const timed = async (out: string, reviewMs: number) => {
      w.reviewer.respond = (prompt) => {
        if (!prompt.startsWith(ARBITER_PROMPT)) w.clock.advance(reviewMs);
        return answerOf(prompt);
      };
      const from = w.reviewer.prompts.length;
      const r = await w.cli([
        "eval",
        "review",
        "--cases",
        fixOnly,
        "--arm",
        "new",
        "--out",
        join(tempDir("devd-review-eval-out-"), out),
        "--repeat",
        "1",
        "--trial-limit",
        "200",
      ]);
      expect(r.code).toBe(EXIT_OK);
      return w.reviewer.prompts
        .slice(from)
        .map((p, i) => [
          p.startsWith(ARBITER_PROMPT),
          w.reviewer.optionsGiven[from + i]?.timeoutMs,
        ]);
    };
    expect(await timed("part.jsonl", 50_000)).toEqual([
      [false, 200_000],
      [true, 150_000],
    ]);
    expect(await timed("whole.jsonl", 200_000)).toEqual([[false, 200_000]]);
    // A rate-limited arbiter call waits and is made again within the trial limit; when the
    // limit runs out first, the trial is an error record, never a score without the answer.
    const arbiterLimited = async (out: string, limitedCalls: number, firstCallMs = 0) => {
      let n = 0;
      w.reviewer.respond = (prompt) => {
        if (!prompt.startsWith(ARBITER_PROMPT)) return answerOf(prompt);
        n++;
        if (n === 1) w.clock.advance(firstCallMs);
        return n <= limitedCalls ? rateLimited() : answerOf(prompt);
      };
      const path = join(tempDir("devd-review-eval-out-"), out);
      const from = w.reviewer.prompts.length;
      const r = await w.cli([
        "eval",
        "review",
        "--cases",
        fixOnly,
        "--arm",
        "new",
        "--out",
        path,
        "--repeat",
        "1",
        "--trial-limit",
        "200",
      ]);
      const read = reviewRecords(readFileSync(path, "utf8"));
      if (!read.ok) throw new Error(read.error);
      const limits = w.reviewer.prompts
        .slice(from)
        .map((p, i) => [
          p.startsWith(ARBITER_PROMPT),
          w.reviewer.optionsGiven[from + i]?.timeoutMs,
        ]);
      return { code: r.code, record: read.value[0], limits };
    };
    const once = await arbiterLimited("arbiter-once.jsonl", 1);
    expect(once.code).toBe(EXIT_OK);
    expect(once.limits).toEqual([
      [false, 200_000],
      [true, 200_000],
      [true, 185_000],
    ]);
    expect(once.record?.outcome).toBe(round3?.verdict);
    expect(once.record?.findings.map((f) => f.arbiter?.holds)).toEqual([false]);
    const always = await arbiterLimited("arbiter-always.jsonl", 100);
    expect(always.code).toBe(1);
    expect(always.limits.filter(([arbiter]) => arbiter).map(([, ms]) => ms)).toEqual([
      200_000, 185_000, 155_000, 95_000, 35_000,
    ]);
    expect(always.record?.outcome).toBe("error");
    expect(always.record?.error).toContain(
      "rate limited: an arbiter call was rate limited 5 times",
    );
    // The arbiter's wait ends past the trial limit (the sleep overshoots): no further arbiter
    // call, and the trial is an error, not scored without the arbiter's answer.
    const sleep = w.clock.sleep.bind(w.clock);
    w.clock.sleep = (ms) => sleep(ms + 2_000);
    const overslept = await arbiterLimited("arbiter-overslept.jsonl", 1, 184_000);
    w.clock.sleep = sleep;
    expect(overslept.limits.filter(([arbiter]) => arbiter)).toHaveLength(1);
    expect(overslept.record?.outcome).toBe("error");
    expect(overslept.record?.error).toContain("an arbiter call was rate limited 1 times");
  });
});

/** A reply that reports `usd` as the call's cost. */
const costing = (reply: Reply, usd: number): Reply =>
  reply.ok ? ok({ ...reply.value, cost_usd: usd }) : err({ ...reply.error, cost_usd: usd });

/** The fix-round cases of the arbitrated card. */
async function fixCases(w: World): Promise<string> {
  await arbitratedCard(w);
  const cases = join(tempDir("devd-review-eval-cases-"), "set");
  expect((await extract(w, cases)).code).toBe(EXIT_OK);
  const fixOnly = join(tempDir("devd-review-eval-fix-"), "set");
  for (const name of readdirSync(cases).filter((n) => n.startsWith("fix-"))) {
    mkdirSync(join(fixOnly, name), { recursive: true });
    writeFileSync(join(fixOnly, name, "case.json"), readFileSync(join(cases, name, "case.json")));
  }
  return fixOnly;
}

describe("devd eval review spends through the guard", () => {
  test("a claude review call and its retry are each capped and charged: 0.10 + 0.05", async () => {
    const w = await setup();
    await landedCard(w);
    const cases = join(tempDir("devd-review-eval-cases-"), "set");
    expect((await extract(w, cases)).code).toBe(EXIT_OK);
    const from = w.reviewer.optionsGiven.length;
    let n = 0;
    w.reviewer.respond = () =>
      n++ === 0 ? costing(rateLimited(), 0.1) : costing(answer("PASS", []), 0.05);
    const out = join(tempDir("devd-review-eval-out-"), "spent.jsonl");
    const r = await w.cli(["eval", "review", "--cases", cases, "--arm", "old", "--out", out]);
    const records = reviewRecords(readFileSync(out, "utf8"));
    if (!records.ok) throw new Error(records.error);
    const first = records.value[0];
    expect(first?.cost_usd).toBeCloseTo(0.15, 9);
    expect(first?.claude_args?.map((a) => a.slice(0, 6))).toEqual([
      ["--model", REVIEW_MODEL, "--setting-sources", "", "--max-budget-usd", "1"],
      ["--model", REVIEW_MODEL, "--setting-sources", "", "--max-budget-usd", "0.9"],
    ]);
    // Every review call got the guard's shape.
    for (const o of w.reviewer.optionsGiven.slice(from)) {
      const shape = o?.shape;
      if (shape === undefined) throw new Error("a review call had no shape");
      expect(shape.env({}).DISABLE_COMPACT).toBe("1");
    }
    // The first trial 0.15, then five more trials of one 0.05 call each.
    expect(r.err).toBe("eval cost: 0.40 USD of 1.00 USD; 6 trials; stopped: none\n");
  });

  test("a codex review trial charges its two claude arbiter calls: 0.15 + 0.20", async () => {
    const w = await setup();
    const fixOnly = await fixCases(w);
    const answerOf = w.reviewer.respond;
    let arbiter = 0;
    w.reviewer.respond = (prompt) => {
      if (!prompt.startsWith(ARBITER_PROMPT)) return costing(answerOf(prompt), 9);
      arbiter++;
      return arbiter === 1 ? costing(rateLimited(), 0.15) : costing(answerOf(prompt), 0.2);
    };
    const out = join(tempDir("devd-review-eval-out-"), "arbiter.jsonl");
    const r = await w.cli([
      "eval",
      "review",
      "--cases",
      fixOnly,
      "--arm",
      "new",
      "--out",
      out,
      "--repeat",
      "1",
      "--tool",
      "codex",
    ]);
    expect(r.code).toBe(EXIT_OK);
    expect(arbiter).toBe(2);
    const records = reviewRecords(readFileSync(out, "utf8"));
    if (!records.ok) throw new Error(records.error);
    // The codex review call is not on the claude ledger; each arbiter call is.
    expect(records.value[0]?.cost_usd).toBeCloseTo(0.35, 9);
    expect(records.value[0]?.claude_args?.map((a) => a[5])).toEqual(["1", "0.85"]);
    expect(r.err).toBe("eval cost: 0.35 USD of 1.00 USD; 1 trials; stopped: none\n");
  });

  test("3 trials whose calls report their cap: one runs, then a budget stop; another codex login exits 2", async () => {
    const w = await setup();
    await landedCard(w);
    const cases = join(tempDir("devd-review-eval-cases-"), "set");
    expect((await extract(w, cases)).code).toBe(EXIT_OK);
    w.reviewer.respond = () => costing(answer("PASS", []), 1);
    const dir = tempDir("devd-review-eval-out-");
    const calls = w.reviewer.prompts.length;
    const r = await w.cli([
      "eval",
      "review",
      "--cases",
      cases,
      "--arm",
      "old",
      "--out",
      join(dir, "stop.jsonl"),
    ]);
    expect(w.reviewer.prompts.length - calls).toBe(1);
    expect(r.code).toBe(1);
    const stop = JSON.parse(r.out.trim().split("\n").at(-1) ?? "");
    expect(stop.stopped).toBe("budget");
    expect(stop.not_run.length).toBeGreaterThanOrEqual(2);
    expect(r.err).toContain("stopped: budget");
    w.login.status = "Logged in using an API key";
    const refused = await w.cli([
      "eval",
      "review",
      "--cases",
      cases,
      "--arm",
      "old",
      "--out",
      join(dir, "refused.jsonl"),
    ]);
    expect(refused.code).toBe(EXIT_USAGE);
    expect(refused.err).toContain("codex cost cannot be bounded: use a ChatGPT login");
    expect(w.reviewer.prompts.length - calls).toBe(1);
  });
});

describe("devd eval review-extract", () => {
  test("leaves out cards and rounds that do not qualify, one line each, and counts them", async () => {
    const w = await setup();
    await landedCard(w);
    const tree = await w.repo.git(["rev-parse", "HEAD^{tree}"]);
    const head = await w.repo.git(["rev-parse", "HEAD"]);
    const base = await w.repo.git(["merge-base", "main", "HEAD"]);
    const repoName = `example-handle2/${basename(w.repo.dir)}`;
    const landed = (card: string, text = "plain text") => {
      w.sql("INSERT INTO cards (card_id, repo) VALUES (?, ?)", card, repoName);
      w.sql("INSERT INTO ship_landings (card_id, commit_sha, at) VALUES (?, ?, 9000)", card, head);
      w.sql(
        "INSERT INTO pmv_verdicts (card_id, commit_sha, verdict, criteria, at) VALUES (?, ?, 'PASS', '[]', 9001)",
        card,
        head,
      );
      w.sql(
        "INSERT INTO card_texts (card_id, connection, title, description, saved_at) VALUES (?, 'one', 't', ?, 1)",
        card,
        text,
      );
    };
    const verdict = (card: string, round: number, b = base, t = tree) =>
      w.sql(
        "INSERT INTO review_verdicts (card_id, base_commit, head_tree, round, verdict, findings, at, rebase_review) VALUES (?, ?, ?, ?, 'PASS', '[]', 5000, 0)",
        card,
        b,
        t,
        round,
      );
    const call = (card: string, round: number, tokens = 10) =>
      w.sql(
        "INSERT INTO events (at, kind, data) VALUES (5001, 'review.call', ?)",
        JSON.stringify({
          card,
          round,
          base_commit: base,
          head_tree: tree,
          outcome: "PASS",
          input_tokens: tokens,
        }),
      );
    const verifiedRow = (card: string) =>
      w.sql(
        "INSERT INTO verifications (card_id, base_commit, tree_id, stage, legacy, passed, verified_at, result, repo_key) VALUES (?, ?, ?, 'static', 0, 1, 1, '{}', '')",
        card,
        base,
        tree,
      );
    const qualifying = (card: string, text?: string) => {
      landed(card, text);
      verdict(card, 1);
      call(card, 1);
      verifiedRow(card);
    };
    landed("B-2");
    w.sql("UPDATE pmv_verdicts SET verdict = 'FAIL' WHERE card_id = 'B-2'");
    landed("B-3");
    w.sql(
      "INSERT INTO followups (card_id, connection, text, status, added_at) VALUES ('B-3', 'one', 'later', 'filed', 1)",
    );
    landed("B-4");
    w.sql(
      "INSERT INTO card_repos (card_id, position, repo_key) VALUES ('B-4', 0, 'x'), ('B-4', 1, 'y')",
    );
    landed("B-5");
    w.sql("DELETE FROM pmv_verdicts WHERE card_id = 'B-5'");
    landed("B-6");
    verdict("B-6", 1, "f".repeat(40));
    landed("B-7");
    verdict("B-7", 1);
    qualifying("B-8");
    w.sql(
      "UPDATE events SET data = json_set(data, '$.input_tokens', 200000) WHERE json_extract(data, '$.card') = 'B-8'",
    );
    landed("B-9");
    verdict("B-9", 2);
    qualifying("C-1", "Is db_password=xxxx right?");
    qualifying("C-2");
    // runReview refuses this text in every trial, so the extractor leaves the card out.
    qualifying("C-3", "Do it.\n\n## Decided\nnot a decision entry\n");
    w.sql("INSERT INTO cards (card_id, repo) VALUES ('D-1', 'example-handle2/elsewhere')");
    w.sql("INSERT INTO ship_landings (card_id, commit_sha, at) VALUES ('D-1', ?, 9000)", head);
    const out = join(tempDir("devd-review-eval-cases-"), "set");
    const before = await snapshot(w);
    const ex = await extract(w, out);
    expect(ex.code).toBe(EXIT_OK);
    const lines = ex.err.split("\n").filter((l) => l !== "");
    expect(lines).toEqual([
      "skipped B-2: a FAIL pmv verdict",
      "skipped B-3: a filed follow-up",
      "skipped B-4: a card of several repositories",
      "skipped B-5: no PASS pmv verdict for the landing",
      "skipped B-6 round 1 (clean): an object is missing",
      "skipped B-7 round 1 (clean): no review.call with its verdict",
      "skipped B-8 round 1 (clean): over --max-tokens",
      "skipped B-9 round 2 (clean): fewer rows than the round",
      expect.stringMatching(
        /^skipped C-1 round 1 \(clean\): refused, the text matches the secret pattern /,
      ),
      "skipped C-3: card text refused by review",
    ]);
    expect(ex.out).toContain("wrote 2 clean and 1 fix-round cases");
    expect(ex.out).toContain('"a FAIL pmv verdict":1');
    expect(ex.out).toContain('"card text refused by review":1');
    expect(readdirSync(out).sort()).toEqual([
      "clean-A-1",
      "clean-C-2",
      expect.stringMatching(/^fix-A-1-\d+$/),
    ]);
    expect(await snapshot(w)).toBe(before);
    const again = await extract(w, out);
    expect(again.code).not.toBe(EXIT_OK);
    expect(again.err).toContain("is not empty");
  });
});

describe("devd eval review-plant", () => {
  test("plants a defect the change's own tests catch, and leaves out a change with no test", async () => {
    const repo = await GitRepo.create(
      { "README.md": "demo\n" },
      join(tempDir("devd-review-plant-"), "demo"),
    );
    const base = await repo.git(["rev-parse", "HEAD"]);
    repo.write(
      "src/sum.ts",
      'export function add(a: number, b: number): number {\n  if (a < 0) throw new Error("negative");\n  return a + b;\n}\n',
    );
    repo.write(
      "test/sum.test.ts",
      'import { expect, test } from "bun:test";\nimport { add } from "../src/sum.ts";\ntest("adds", () => {\n  expect(add(1, 2)).toBe(3);\n});\ntest("refuses a negative", () => {\n  expect(() => add(-1, 2)).toThrow();\n});\n',
    );
    await repo.commitAll("add");
    const tested = await repo.git(["rev-parse", "HEAD^{tree}"]);
    const testedCommit = await repo.git(["rev-parse", "HEAD"]);
    repo.write("docs.md", "no test here\n");
    await repo.commitAll("docs");
    const untested = await repo.git(["rev-parse", "HEAD^{tree}"]);
    const mk = (name: string, from: string, tree: string): ReviewCase => ({
      name,
      kind: "clean",
      repo: repo.dir,
      base_commit: from,
      head_tree: tree,
      round_at: 1,
      card: { id: name, title: "t", description: "d" },
      restore: { review_verdicts: [], finding_replies: [], review_budget: null, verifications: [] },
    });
    const cases = join(tempDir("devd-review-plant-cases-"), "set");
    for (const c of [mk("clean-a", base, tested), mk("clean-b", testedCommit, untested)]) {
      mkdirSync(join(cases, c.name), { recursive: true });
      writeFileSync(join(cases, c.name, "case.json"), caseText(c));
    }
    const out: string[] = [];
    const errs: string[] = [];
    const home = tempDir("devd-review-plant-home-");
    const plant = (...flags: string[]) =>
      main(["eval", "review-plant", "--cases", cases, "--test-cmd", "bun test {tests}", ...flags], {
        clock: new SupervisedClock(1_000),
        env: { HOME: home },
        cwd: repo.dir,
        out: (t) => out.push(t),
        err: (t) => errs.push(t),
        which: () => null,
        tracker: () => {
          throw new Error("no tracker");
        },
        reviewer: new FakeReviewer(() => answer("PASS", [])).factory(),
        verifyResults: storedVerifyResults,
        runner: () => {
          throw new Error("no session");
        },
        git: gitRunner,
        codeHost: () => {
          throw new Error("no ship");
        },
        readStdin: async () => "",
      });
    expect(await plant("--out", cases)).toBe(EXIT_OK);
    expect(errs.join("")).toBe("left out clean-b: no test file in the change\n");
    const set = loadReviewCases(cases);
    if (!set.ok) throw new Error(set.error);
    const planted = set.value.cases.find((c) => c.kind === "planted");
    expect(planted?.name).toBe("clean-a-planted");
    expect(out.join("")).toContain(`set ${set.value.set} (3 cases)\n`);
    expect(planted?.defect?.twin).toBe("clean-a");
    expect(out.join("")).toContain(
      `clean-a-planted ${planted?.defect?.operator} ${planted?.defect?.file}:`,
    );
    expect(existsSync(join(cases, "clean-b-planted"))).toBe(false);
    // --count stops after that many planted cases, in name order: clean-b is never tried.
    const counted = join(tempDir("devd-review-plant-count-"), "set");
    out.length = 0;
    errs.length = 0;
    expect(await plant("--out", counted, "--count", "1")).toBe(EXIT_OK);
    expect(errs).toEqual([]);
    expect(out.join("")).toContain(`planted 1 cases in ${counted}\n`);
    expect(readdirSync(counted)).toEqual(["clean-a-planted"]);
    // The defect is one the tests catch: they pass on the clean tree and fail on the planted one.
    const defect = planted?.defect;
    if (defect === undefined) throw new Error("no defect");
    const work = tempDir("devd-review-plant-check-");
    await repo.git(["--work-tree", work, "checkout", tested, "--", "."]);
    const bunTest = () =>
      exec({
        cmd: "bun",
        args: ["test", "test/sum.test.ts"],
        purpose: "test: the change's tests",
        timeoutMs: CHILD_MS,
        cwd: work,
      });
    expect((await bunTest()).exitCode).toBe(0);
    const lines = readFileSync(join(work, defect.file), "utf8").split("\n");
    expect(lines[defect.line - 1]).toBe(defect.before);
    if (defect.after === null) lines.splice(defect.line - 1, 1);
    else lines[defect.line - 1] = defect.after;
    writeFileSync(join(work, defect.file), lines.join("\n"));
    if (defect.operator === "drop-assert") return;
    expect((await bunTest()).exitCode).not.toBe(0);
  });
});
