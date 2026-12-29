/**
 * `devd review reply`: the Engineer's answer to each finding of the latest review. Real git
 * for the commit checks and the review key, a fake tracker for the card text, and a fake
 * reviewer that records the prompts. The worker cases run against the fake HQ.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CliDeps, EXIT_OK, EXIT_USAGE } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { type NewReviewVerdict, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { budget } from "../../helpers/budget.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { HqWorld, homeWith, SESSION_ENV } from "../../helpers/hq-world.ts";
import { priorFindingsOf } from "../../helpers/review-input.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// The worst test makes one review and a few reply commands, each of which runs up to three
// git children. Setup is a repo with two commits and a branch (about 12).
setDefaultTimeout(budget({ git: 40 }));

/** The command, loaded inside a test so a base without it fails by assertion, not at load. */
async function replyCommandOf() {
  const mod = await import("../../../src/cli/review.ts").catch(() => null);
  expect(mod?.replyCommand).toBeDefined();
  if (mod === null) throw new Error("no reply command");
  return mod.replyCommand;
}

const own = () => lastingTempDir("devd-review-reply-", () => {});

const CARD = "A-1";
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
};

const TEXT = (decided: string) => `add() returns the sum.

## Acceptance criteria
C1 | kind: pre-merge | assert: add sums

## Decided
${decided}

## Files
\`src/sum.ts\` \`.devd/**\` \`moved.txt\`
`;
const D1 = "* D1 | scope: src/sum.ts | topic: odd inputs | reason: the caller handles them";
const D2 = "* D2 | scope: docs/** | topic: docs | reason: out of scope";

const EXTRA = {
  criterion_ref: "C1",
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: null,
  also: [],
};
const f = (id: string, over: object = {}) => ({
  id,
  severity: "major",
  file: "src/sum.ts",
  line: 2,
  problem: `problem ${id}`,
  fix: "change it",
  ...EXTRA,
  disposition: "blocking",
  ...over,
});
const row = (
  round: number,
  findings: object[],
  key = { base: "b".repeat(40), tree: "c".repeat(40) },
): NewReviewVerdict => ({
  card_id: CARD,
  base_commit: key.base,
  head_tree: key.tree,
  round,
  verdict: "FAIL",
  findings: JSON.stringify(findings),
});

async function setup(decided = `${D1}\n${D2}`) {
  const home = own();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const dbPath = join(home, ".devd", "devd.db");
  const tracker = new FakeTracker([{ id: "todo", name: "Todo" }]);
  tracker.put(CARD, "Todo", "Make add() add", TEXT(decided));
  const { factory } = fakeFactory({ one: tracker });
  const repo = await GitRepo.create({ "src/sum.ts": "export const add = () => 0;\n" }, own());
  await repo.git(["checkout", "-q", "-b", "side"]);
  repo.write("side.txt", "side\n");
  await repo.commitAll("side only");
  const side = await repo.git(["rev-parse", "HEAD"]);
  await repo.git(["checkout", "-q", "main"]);
  await repo.git(["checkout", "-q", "-b", "work"]);
  repo.write("src/sum.ts", "export const add = (a: number, b: number) => a + b;\n");
  await repo.commitAll("implement add");
  const head = await repo.git(["rev-parse", "HEAD"]);
  const clock = new SupervisedClock(1_000);
  const reviewer = new FakeReviewer(() =>
    ok({ message: JSON.stringify({ verdict: "PASS", findings: [] }), usage: null }),
  );
  const depsOf = (env: Record<string, string>, out: string[], errs: string[]): CliDeps => ({
    clock,
    env: { HOME: home, DEVD_TEST_KEY_ONE: "sentinel-value-one", ...env },
    cwd: repo.dir,
    out: (t) => out.push(t),
    err: (t) => errs.push(t),
    which: () => null,
    tracker: factory,
    reviewer: reviewer.factory(),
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
  async function cli(argv: readonly string[], env: Record<string, string> = {}) {
    const out: string[] = [];
    const errs: string[] = [];
    const code = await main(argv, depsOf(env, out, errs));
    return { code, out: out.join(""), err: errs.join("") };
  }
  /** The reply command with the hook that runs between its read and its write. */
  async function replyWithHook(argv: readonly string[], hook: () => Promise<void>) {
    const out: string[] = [];
    const errs: string[] = [];
    const loaded = loadConfig(join(home, ".devd", "config.json"));
    if (!loaded.ok) throw new Error("no config");
    const replyCommand = await replyCommandOf();
    const code = await replyCommand(
      argv,
      loaded.value,
      join(home, ".devd"),
      depsOf({}, out, errs),
      hook,
    );
    return { code, out: out.join(""), err: errs.join("") };
  }
  // A reply must be later than the FAIL row it answers, so the clock moves before each reply.
  const reply = (...flags: string[]) => {
    clock.advance(1);
    return cli(["review", "reply", "--card", CARD, "--repo", repo.dir, ...flags]);
  };
  function withStore<T>(fn: (s: Store) => T): T {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return fn(opened.value);
    } finally {
      opened.value.close();
    }
  }
  async function key() {
    const base = await repo.git(["merge-base", "main", "HEAD"]);
    return { base, tree: await repo.git(["rev-parse", "HEAD^{tree}"]) };
  }
  function verified(k: { base: string; tree: string }) {
    const result = VerifyResult.parse({
      card_id: CARD,
      base_commit: k.base,
      head_commit: k.base,
      tree_id: k.tree,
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
          base_commit: k.base,
          tree_id: k.tree,
          passed: true,
          verified_at: 500,
          result,
        },
        "static",
      ),
    );
  }
  withStore((s) => {
    s.addReviewCap(CARD, "fix");
    s.addReviewCap(CARD, "fix");
  });
  const replies = () => withStore((s) => s.findingRepliesForCard(CARD));
  return {
    repo,
    head,
    side,
    tracker,
    reviewer,
    cli,
    reply,
    replyWithHook,
    withStore,
    key,
    verified,
    replies,
    home,
  };
}

const FINDINGS = [
  f("F1"),
  f("F2", { file: "docs/readme.md" }),
  f("F3", { disposition: "decided", decided_ref: "D1" }),
];
const seed = (t: Awaited<ReturnType<typeof setup>>) =>
  t.withStore((s) => s.recordReviewVerdict(row(1, FINDINGS)));

describe("devd review reply refusals", () => {
  const cases: [string, (t: Awaited<ReturnType<typeof setup>>) => string[], string][] = [
    [
      "a finding id the card lacks",
      () => ["--finding", "F9", "--disputed", "no"],
      "no blocking finding F9 in its latest review; qualifying: F1, F2",
    ],
    ["a decided finding", () => ["--finding", "F3", "--disputed", "no"], "no blocking finding F3"],
    [
      "a commit not in the repo",
      () => ["--finding", "F1", "--fixed", "deadbeef"],
      "deadbeef is not a commit",
    ],
    [
      "a commit on another branch",
      (t) => ["--finding", "F1", "--fixed", t.side],
      "is not an ancestor of HEAD",
    ],
    ["a value that is not hex", () => ["--finding", "F1", "--fixed", "xyz"], "not 7 to 40 hex"],
    [
      "an unknown decided entry",
      () => ["--finding", "F1", "--decided-by", "D9"],
      "no Decided entry D9",
    ],
    [
      "a decided entry of another scope",
      () => ["--finding", "F1", "--decided-by", "D2"],
      "does not cover src/sum.ts",
    ],
    ["a blank reason", () => ["--finding", "F1", "--disputed", ""], "the reason is blank"],
    [
      "a reason of 501 characters",
      () => ["--finding", "F1", "--disputed", "x".repeat(501)],
      "longer than 500",
    ],
    [
      "two flags",
      () => ["--finding", "F1", "--disputed", "a", "--decided-by", "D1"],
      "exactly one of",
    ],
    ["no flag", () => ["--finding", "F1"], "exactly one of"],
  ];
  for (const [name, flags, text] of cases) {
    test(`${name} exits 2 and writes nothing`, async () => {
      const t = await setup();
      seed(t);
      const res = await t.reply(...flags(t));
      expect(res.code).toBe(EXIT_USAGE);
      expect(res.err).toContain(text);
      expect(t.replies()).toEqual([]);
    });
  }

  test("decided-by reads the inferred project's saved card text", async () => {
    const t = await setup();
    writeFileSync(
      join(t.home, ".devd", "config.json"),
      JSON.stringify({
        connections: { one: config.connections.one, two: { ...config.connections.one, team: "B" } },
        projects: { p1: config.projects.p1, p2: { repo: "/r/o/two", connection: "two" } },
      }),
    );
    seed(t);
    t.withStore((s) => {
      s.insertSession({
        session_id: "s1",
        name: "engineer:A-1",
        role: "engineer",
        card_id: CARD,
        project: "p2",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: t.repo.dir,
        status: "running",
        started_at: 1,
      });
      s.saveCardText({
        card_id: LinearId.parse(CARD),
        connection: "one",
        title: "wrong",
        description: TEXT(""),
        saved_at: 1,
      });
      s.saveCardText({
        card_id: LinearId.parse(CARD),
        connection: "two",
        title: "right",
        description: TEXT(D1),
        saved_at: 1,
      });
    });
    const result = await t.cli(
      [
        "review",
        "reply",
        "--card",
        CARD,
        "--repo",
        t.repo.dir,
        "--finding",
        "F1",
        "--decided-by",
        "D1",
      ],
      { DEVD_SESSION_ID: "s1", DEVD_TEST_KEY_ONE: "" },
    );
    expect(result.code).toBe(EXIT_OK);
    expect(t.replies().at(-1)).toMatchObject({ finding_id: "F1", kind: "decided-by", ref: "D1" });
  });

  test("the three forms are accepted, one row each", async () => {
    const t = await setup();
    seed(t);
    expect((await t.reply("--finding", "F1", "--fixed", t.head)).code).toBe(EXIT_OK);
    expect((await t.reply("--finding", "F1", "--decided-by", "D1")).code).toBe(EXIT_OK);
    const why = "the helper is also used by X";
    expect((await t.reply("--finding", "F1", "--disputed", why)).out).toBe(
      `replied disputed to F1 on ${CARD}\n`,
    );
    expect(t.replies().map((r) => [r.kind, r.ref, r.reason, r.after_row])).toEqual([
      ["fixed", t.head, null, 1],
      ["decided-by", "D1", null, 1],
      ["disputed", null, why, 1],
    ]);
  });
});

describe("a reply against a stale snapshot", () => {
  test("a review row between the read and the write refuses it; without it the reply is accepted", async () => {
    const t = await setup();
    seed(t);
    const stale = await t.replyWithHook(
      ["--card", CARD, "--finding", "F1", "--disputed", "no"],
      async () => {
        t.withStore((s) => s.recordReviewVerdict(row(2, FINDINGS)));
      },
    );
    expect(stale.code).toBe(EXIT_USAGE);
    expect(stale.err).toContain("a review ran since you read the findings");
    expect(t.replies()).toEqual([]);
    const fresh = await t.reply("--finding", "F1", "--disputed", "no");
    expect(fresh.code).toBe(EXIT_OK);
    expect(t.replies().map((r) => r.after_row)).toEqual([2]);
  });

  test("a waiver between the read and the write is refused on HQ as already waived", async () => {
    const t = await setup();
    seed(t);
    const res = await t.replyWithHook(
      ["--card", CARD, "--finding", "F1", "--disputed", "no"],
      async () => {
        t.withStore((s) =>
          s.waiveFinding({
            card: CARD,
            finding: "F1",
            reason: "ruled",
            caller_role: "tl",
            session_id: null,
          }),
        );
      },
    );
    expect(res.code).toBe(EXIT_USAGE);
    expect(res.err).toContain("already waived");
    expect(t.replies()).toEqual([]);
  });

  test("a carried PASS row between the read and the write does not make it stale", async () => {
    const t = await setup();
    const old = { base: "d".repeat(40), tree: "e".repeat(40) };
    t.withStore((s) => {
      s.recordReviewVerdict({
        ...row(1, []),
        verdict: "PASS",
        base_commit: old.base,
        head_tree: old.tree,
      });
      s.recordReviewVerdict(row(2, FINDINGS));
    });
    const lastReal = t.withStore((s) => s.latestReviewVerdictForCard(CARD)?.id);
    const res = await t.replyWithHook(
      ["--card", CARD, "--finding", "F1", "--disputed", "no"],
      async () => {
        t.withStore((s) => {
          expect(s.carryReview(CARD, old, { base: "f".repeat(40), tree: "9".repeat(40) })).toBe(
            true,
          );
        });
      },
    );
    expect(res.code).toBe(EXIT_OK);
    expect(t.replies().map((r) => r.after_row)).toEqual([lastReal ?? -1]);
  });

  /** A worker whose HQ holds one FAIL row; `reply` runs the command with a hook between its read and write. */
  async function workerRig(before: (s: Store) => void = () => {}) {
    const clock = new SupervisedClock(1_000);
    const world = new HqWorld(clock);
    world.store((s) => {
      before(s);
      s.recordReviewVerdict(row(1, FINDINGS));
    });
    const home = homeWith({ ...config, hq: { host: "hq.tail.net", user: "dev", key: "/keys/id" } });
    const loaded = loadConfig(join(home, ".devd", "config.json"));
    if (!loaded.ok) throw new Error("no config");
    const errs: string[] = [];
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...SESSION_ENV },
      cwd: "/nonexistent",
      out: () => {},
      err: (t) => errs.push(t),
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
      transport: world,
    };
    const replyCommand = await replyCommandOf();
    const reply = (hook: () => Promise<void>) =>
      replyCommand(
        ["--card", CARD, "--finding", "F1", "--disputed", "no"],
        loaded.value,
        join(home, ".devd"),
        deps,
        hook,
      );
    return { world, reply, errs: () => errs.join("") };
  }

  test("on a worker, a review row inserted on HQ between the read and the write refuses it", async () => {
    const t = await workerRig();
    const code = await t.reply(async () => {
      t.world.store((s) => s.recordReviewVerdict(row(2, FINDINGS)));
    });
    expect(code).toBe(EXIT_USAGE);
    expect(t.errs()).toContain("a review ran since you read the findings");
    expect(t.world.store((s) => s.findingRepliesForCard(CARD))).toEqual([]);
    expect(await t.reply(async () => {})).toBe(EXIT_OK);
    expect(t.world.store((s) => s.findingRepliesForCard(CARD).map((r) => r.after_row))).toEqual([
      2,
    ]);
  });

  test("on a worker, a waiver committed on HQ between the read and the write is refused there", async () => {
    const t = await workerRig();
    const code = await t.reply(async () => {
      t.world.store((s) =>
        s.waiveFinding({
          card: CARD,
          finding: "F1",
          reason: "ruled",
          caller_role: "tl",
          session_id: null,
        }),
      );
    });
    expect(code).toBe(EXIT_USAGE);
    expect(t.errs()).toContain("already waived");
    expect(t.world.store((s) => s.findingRepliesForCard(CARD))).toEqual([]);
  });

  test("on a worker, a carried PASS row inserted on HQ does not make it stale", async () => {
    const old = { base: "d".repeat(40), tree: "e".repeat(40) };
    const t = await workerRig((s) =>
      s.recordReviewVerdict({
        ...row(1, []),
        verdict: "PASS",
        base_commit: old.base,
        head_tree: old.tree,
      }),
    );
    const lastReal = t.world.store((s) => s.latestReviewVerdictForCard(CARD)?.id ?? -1);
    const code = await t.reply(async () => {
      t.world.store((s) => {
        expect(s.carryReview(CARD, old, { base: "f".repeat(40), tree: "9".repeat(40) })).toBe(true);
      });
    });
    expect(code).toBe(EXIT_OK);
    expect(t.world.store((s) => s.findingRepliesForCard(CARD).map((r) => r.after_row))).toEqual([
      lastReal,
    ]);
  });
});

describe("replies reach the next review", () => {
  let moved = 0;
  /** `newTree` commits a change first: a call on the tree of the latest FAIL row is refused. */
  const next = async (t: Awaited<ReturnType<typeof setup>>, newTree = false) => {
    if (newTree) {
      t.repo.write("moved.txt", `${++moved}\n`);
      await t.repo.commitAll(`move ${moved}`);
    }
    const k = await t.key();
    t.verified(k);
    const res = await t.cli([
      "review",
      "--card",
      CARD,
      "--project",
      "p1",
      "--repo",
      t.repo.dir,
      "--json",
    ]);
    return { res, prompt: t.reviewer.prompts.at(-1) ?? "", k };
  };

  test("fixed, decided-by and disputed give fixed, decided and open, each with its reply", async () => {
    const t = await setup();
    const k = await t.key();
    const same = (n: number) => row(n, [f("F1"), f("F2"), f("F3")], k);
    t.withStore((s) => s.recordReviewVerdict(same(1)));
    await t.reply("--finding", "F1", "--fixed", t.head);
    await t.reply("--finding", "F2", "--decided-by", "D1");
    await t.reply("--finding", "F3", "--disputed", "the helper is also used by X");
    const { prompt } = await next(t);
    const prior = priorFindingsOf(prompt);
    expect(prior.map((p) => [p.id, p.status])).toEqual([
      ["F1", "fixed"],
      ["F2", "decided"],
      ["F3", "open"],
    ]);
    expect(prior[0]?.reply).toEqual({ kind: "fixed", ref: t.head, reason: null });
    expect(prior[1]?.reply).toEqual({ kind: "decided-by", ref: "D1", reason: null });
    expect(prior[2]?.reply).toEqual({
      kind: "disputed",
      ref: null,
      reason: "the helper is also used by X",
    });
  });

  const decidedThenChange = async (decided: string) => {
    const t = await setup();
    const k = await t.key();
    t.withStore((s) => s.recordReviewVerdict(row(1, [f("F1")], k)));
    await t.reply("--finding", "F1", "--decided-by", "D1");
    t.tracker.put(CARD, "Todo", "Make add() add", TEXT(decided));
    return priorFindingsOf((await next(t)).prompt)[0];
  };

  test("a decided-by reply whose entry is removed from the card is not applied", async () => {
    expect(await decidedThenChange(D2)).toMatchObject({ status: "open", reply: null });
  });

  test("a decided-by reply whose entry's scope no longer matches is not applied", async () => {
    const moved = "* D1 | scope: docs/** | topic: t | reason: r";
    expect(await decidedThenChange(moved)).toMatchObject({ status: "open", reply: null });
  });

  test("a re-listed decided-by finding keeps decided without evidence and blocks with it", async () => {
    const t = await setup();
    const k = await t.key();
    t.withStore((s) => s.recordReviewVerdict(row(1, [f("F2", { file: "src/sum.ts" })], k)));
    await t.reply("--finding", "F2", "--decided-by", "D1");
    const again = (evidence: string | null) => ({
      severity: "major",
      file: "src/sum.ts",
      line: 2,
      problem: "again",
      fix: "change it",
      ...EXTRA,
      criterion_ref: null,
      prior_ref: "F2",
      evidence,
    });
    t.reviewer.respond = () =>
      ok({ message: JSON.stringify({ findings: [again(null)] }), usage: null });
    await next(t);
    const quiet = t.withStore((s) => s.latestReviewVerdictForCard(CARD));
    expect(quiet?.verdict).toBe("PASS");
    expect(JSON.parse(quiet?.findings ?? "[]")[0]).toMatchObject({
      disposition: "decided",
      decided_ref: "D1",
    });
    t.reviewer.respond = () =>
      ok({ message: JSON.stringify({ findings: [again("a failing case")] }), usage: null });
    await next(t);
    const loud = t.withStore((s) => s.latestReviewVerdictForCard(CARD));
    expect(loud?.verdict).toBe("FAIL");
    expect(JSON.parse(loud?.findings ?? "[]")[0]).toMatchObject({ disposition: "blocking" });
  });

  test("a reply before the finding's latest listing is stale, also when the round column is lower", async () => {
    const t = await setup();
    const k = await t.key();
    t.withStore((s) => {
      for (const round of [1, 2, 3]) s.recordReviewVerdict(row(round, [f("F1")], k));
    });
    await t.reply("--finding", "F1", "--fixed", t.head);
    // A rebase starts the round count again: the fourth row has round 1.
    t.withStore((s) => s.recordReviewVerdict(row(1, [f("F1")], k)));
    expect(priorFindingsOf((await next(t, true)).prompt)[0]).toMatchObject({
      status: "open",
      reply: null,
    });
  });

  test("a widened listing keeps a fixed reply fresh, a later plain listing makes it stale", async () => {
    const t = await setup();
    const k = await t.key();
    t.withStore((s) => s.recordReviewVerdict(row(1, [f("F1")], k)));
    await t.reply("--finding", "F1", "--fixed", t.head);
    t.withStore((s) => s.recordReviewVerdict(row(2, [f("F1", { disposition: "widened" })], k)));
    expect(priorFindingsOf((await next(t, true)).prompt)[0]).toMatchObject({ status: "fixed" });
    t.withStore((s) => s.recordReviewVerdict(row(3, [f("F1")], k)));
    expect(priorFindingsOf((await next(t, true)).prompt)[0]).toMatchObject({
      status: "open",
      reply: null,
    });
  });

  test("a second reply replaces the first, and a waiver wins over every reply", async () => {
    const t = await setup();
    const k = await t.key();
    t.withStore((s) => s.recordReviewVerdict(row(1, [f("F1"), f("F2")], k)));
    await t.reply("--finding", "F1", "--fixed", t.head);
    await t.reply("--finding", "F1", "--disputed", "still wrong");
    await t.reply("--finding", "F2", "--decided-by", "D1");
    await t.reply("--finding", "F2", "--fixed", t.head);
    const before = priorFindingsOf((await next(t)).prompt);
    expect(before.map((p) => [p.id, p.status])).toEqual([
      ["F1", "open"],
      ["F2", "fixed"],
    ]);
    t.withStore((s) =>
      s.waiveFinding({
        card: CARD,
        finding: "F2",
        reason: "ruled",
        caller_role: "tl",
        session_id: null,
      }),
    );
    const after = priorFindingsOf((await next(t)).prompt);
    expect(after[1]).toMatchObject({ id: "F2", status: "waived", reply: null });
  });
});
