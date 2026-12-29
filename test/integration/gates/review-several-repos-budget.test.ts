/**
 * A card of two repos after its first review: replies to findings, the review budgets and
 * the scope check of `devd review raise-cap`. Real git worktrees on the card branch, a fake
 * tracker and a fake reviewer. The worker cases run against the fake HQ.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type CliDeps,
  EXIT_FAIL,
  EXIT_OK,
  EXIT_REVIEW_CAP_REACHED,
  EXIT_USAGE,
} from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import * as address from "../../../src/messages/address.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { budget } from "../../helpers/budget.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import {
  depsFor,
  HQ_SSH,
  HqWorld,
  homeWith,
  remoteCall,
  SESSION_ENV,
} from "../../helpers/hq-world.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// Setup is two repos of 6 git children each. The worst test then makes 3 commits (3 each)
// and 3 reviews of two repos (24 each): 12 + 9 + 72 = 93, above the tier cap.
setDefaultTimeout(budget({ git: 93 }));

const own = () => lastingTempDir("devd-review-repos-budget-", () => {});

type Key = "a" | "b";
const STATES = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const SCOPE = (...scopes: string[]) =>
  `v holds the text of its repo.\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: v holds the text\n\n## Decided\n\n${scopes
    .map((s, i) => `D${i + 1} | scope: ${s} | topic: t${i} | reason: r`)
    .join("\n")}\n`;

const EXTRA = {
  criterion_ref: "C1",
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: null,
  also: [],
};
const finding = (file: string, over: object = {}) => ({
  severity: "major",
  file,
  line: 1,
  problem: `problem in ${file}`,
  fix: "change it",
  ...EXTRA,
  ...over,
});
const PASS = JSON.stringify({ verdict: "PASS", findings: [] });
const FAIL = JSON.stringify({ verdict: "FAIL", findings: [finding("b/src/b.ts")] });

function digest(lines: readonly (readonly [string, string])[]): string {
  return createHash("sha1")
    .update(lines.map(([key, id]) => `${key} ${id}\n`).join(""))
    .digest("hex");
}

/** A clone with the worktree of `card` on the card branch; one commit adds `src/<key>.ts`. */
async function tree(card: string, key: Key) {
  const repo = await GitRepo.create({ "same.ts": "export const v = 0;\n" }, own());
  const dir = join(repo.dir, ".devd", "worktrees", card);
  await repo.git(["worktree", "add", "-q", "-b", `devd/${card}`, dir, "main"]);
  const git = (...args: string[]) => repo.git(["-C", dir, ...args]);
  const commit = async (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    await git("add", "-A");
    await git("commit", "-q", "-m", `change ${path}`);
    return git("rev-parse", "HEAD");
  };
  const head = await commit(`src/${key}.ts`, `export const from = "${key}";\n`);
  const ids = async () => ({
    base: await git("merge-base", "main", "HEAD"),
    tree: await git("rev-parse", "HEAD^{tree}"),
  });
  return { repo, dir, git, commit, head, ids };
}

async function pair(card: string) {
  return { a: await tree(card, "a"), b: await tree(card, "b") };
}

const specPass = (s: Store, card: string, text: string, round = 1) => {
  s.addSpecReview({
    card_id: card,
    round,
    verdict: "PASS",
    reply: "",
    draft_sha256: createHash("sha256").update(text).digest("hex"),
    draft: text,
  });
  seedSpecState(s, card, "PASS", text);
};

/** Card A-1 of the repos a and b on HQ, with both worktrees recorded there. */
async function setup(text = SCOPE("a/**", "b/**")) {
  const CARD = "A-1";
  const home = own();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {
        one: {
          kind: "linear",
          workspace: "personal",
          team: "A",
          api_key_env: "DEVD_TEST_KEY_ONE",
          states: STATES,
        },
      },
      projects: { p1: { repo: "/r/example-handle2/one", connection: "one" } },
    }),
  );
  const tracker = new FakeTracker([
    { id: "todo", name: "Todo" },
    { id: "review", name: "In Review" },
  ]);
  tracker.put(CARD, "Todo", "Change v", text);
  const { factory } = fakeFactory({ one: tracker });
  const trees = await pair(CARD);
  const reviewer = new FakeReviewer(() => ok({ message: PASS, usage: null }));
  const clock = new SupervisedClock(1_000);
  const dbPath = join(home, ".devd", "devd.db");
  function withStore<T>(fn: (store: Store) => T): T {
    const store = Store.open(dbPath, new FakeClock(700));
    if (!store.ok) throw new Error(store.error.kind);
    try {
      return fn(store.value);
    } finally {
      store.value.close();
    }
  }
  withStore((s) => {
    const keys: readonly Key[] = ["a", "b"];
    const set = s.setCardRepos(
      CARD,
      keys.map((k) => ({ repo_key: k, clone_root: trees[k].repo.dir })),
    );
    if (!set.ok) throw new Error(set.error.kind);
    for (const k of keys)
      s.recordWorktree({
        card_id: CARD,
        machine: "hq",
        path: trees[k].dir,
        branch: `devd/${CARD}`,
        created_at: 1,
        repo_key: k,
      });
    specPass(s, CARD, text);
  });
  /** Stores a PASS static verify for HEAD of each repo, under its key. */
  async function verified(keys: readonly Key[] = ["a", "b"]) {
    for (const k of keys) {
      const { base, tree: treeId } = await trees[k].ids();
      const result = VerifyResult.parse({
        card_id: CARD,
        base_commit: base,
        head_commit: base,
        tree_id: treeId,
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
            tree_id: treeId,
            passed: true,
            verified_at: 500,
            result,
          },
          "static",
          k,
        ),
      );
    }
  }
  async function cli(argv: readonly string[]) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_TEST_KEY_ONE: "sentinel-value-one" },
      cwd: trees.a.dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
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
    };
    const code = await main(argv, deps);
    return { code, out, err: errText };
  }
  async function review() {
    const res = await cli(["review", "--card", CARD, "--project", "p1", "--json"]);
    const json: Record<string, unknown> = res.out === "" ? {} : JSON.parse(res.out);
    return { ...res, json };
  }
  // A reply must be later than the FAIL row it answers, so the clock moves before each reply.
  const reply = (...flags: string[]) => {
    clock.advance(1);
    return cli(["review", "reply", "--card", CARD, ...flags]);
  };
  async function unionKey() {
    const a = await trees.a.ids();
    const b = await trees.b.ids();
    return {
      base: digest([
        ["a", a.base],
        ["b", b.base],
      ]),
      tree: digest([
        ["a", a.tree],
        ["b", b.tree],
      ]),
    };
  }
  const budgetNow = () => withStore((s) => s.reviewBudget(CARD));
  const rows = () => withStore((s) => s.reviewVerdictsForCard(CARD).length);
  const raise = (...flags: string[]) => cli(["review", "raise-cap", CARD, ...flags]);
  return {
    CARD,
    trees,
    tracker,
    reviewer,
    cli,
    review,
    reply,
    verified,
    unionKey,
    withStore,
    budgetNow,
    rows,
    raise,
  };
}

describe("a reply to a finding of a card of two repos", () => {
  test("a fixed reply is checked in the repo that the file's prefix names", async () => {
    const t = await setup();
    t.withStore((s) =>
      s.recordReviewVerdict({
        card_id: t.CARD,
        base_commit: "b".repeat(40),
        head_tree: "c".repeat(40),
        round: 1,
        verdict: "FAIL",
        findings: JSON.stringify(
          ["F1", "F2", "F3"].map((id, i) =>
            finding(i === 2 ? "a/src/a.ts" : "b/src/b.ts", { id, disposition: "blocking" }),
          ),
        ),
      }),
    );
    const { a, b } = t.trees;
    expect(a.head).not.toBe(b.head);
    // The command runs in the worktree of repo a; the commit of repo b is found in repo b.
    const inB = await t.reply("--finding", "F1", "--fixed", b.head);
    expect(inB.err).toBe("");
    expect(inB.code).toBe(EXIT_OK);
    // A commit of repo a does not answer a finding in repo b, also with `--repo` of repo a.
    for (const extra of [[], ["--repo", a.dir]]) {
      const wrong = await t.reply("--finding", "F2", "--fixed", a.head, ...extra);
      expect(wrong.code).toBe(EXIT_USAGE);
      expect(wrong.err).toContain(`${a.head} is not a commit in ${b.dir}`);
    }
    expect((await t.reply("--finding", "F3", "--fixed", b.head)).err).toContain(
      `${b.head} is not a commit in ${a.dir}`,
    );
    expect((await t.reply("--finding", "F3", "--fixed", a.head)).code).toBe(EXIT_OK);
  });

  test("a repo of the card with no worktree, or a file in no repo: the reply is refused", async () => {
    const t = await setup();
    t.withStore((s) =>
      s.recordReviewVerdict({
        card_id: t.CARD,
        base_commit: "b".repeat(40),
        head_tree: "c".repeat(40),
        round: 1,
        verdict: "FAIL",
        findings: JSON.stringify([
          finding("b/src/b.ts", { id: "F1", disposition: "blocking" }),
          finding("c/src/c.ts", { id: "F2", disposition: "blocking" }),
        ]),
      }),
    );
    const { a } = t.trees;
    const none = await t.reply("--finding", "F2", "--fixed", a.head);
    expect(none.code).toBe(EXIT_USAGE);
    expect(none.err).toContain(`c/src/c.ts of finding F2 is in no repo of ${t.CARD}`);
    // With no worktree of repo b, the commit of repo a is not checked in the caller's directory.
    t.withStore((s) => s.deleteWorktree(t.CARD, "hq", "b"));
    for (const extra of [[], ["--repo", a.dir]]) {
      const res = await t.reply("--finding", "F1", "--fixed", a.head, ...extra);
      expect(res.code).toBe(EXIT_USAGE);
      expect(res.err).toContain(`${t.CARD} has no worktree for repo b on hq`);
    }
  });
});

describe("the review budgets of a card of two repos", () => {
  test("a call is one round: two calls use two rounds, and the cap refuses the next", async () => {
    const t = await setup();
    t.reviewer.respond = () => ok({ message: FAIL, usage: null });
    await t.verified();
    const first = await t.review();
    expect(first.json).toMatchObject({ outcome: "verdict", verdict: "FAIL", round: 1, cap: 9 });
    expect(first.json.budget).toBe("normal");
    await t.trees.b.commit("src/b.ts", "export const from = 2;\n");
    await t.verified(["b"]);
    expect((await t.review()).json).toMatchObject({ round: 2, cap: 9, budget: "normal" });
    expect(t.reviewer.prompts).toHaveLength(2);
    expect(t.budgetNow()).toMatchObject({ rounds_used: 2, rebase_rounds_used: 0 });
    expect(t.rows()).toBe(2);
    // Rounds 3 to 9 are stored, not run, to keep the test fast.
    const key = await t.unionKey();
    t.withStore((s) => {
      for (let round = 3; round <= 9; round++)
        s.recordReviewVerdict({
          card_id: t.CARD,
          base_commit: key.base,
          head_tree: key.tree,
          round,
          verdict: "FAIL",
          findings: "[]",
        });
    });
    const tenth = await t.review();
    expect(tenth.code).toBe(EXIT_REVIEW_CAP_REACHED);
    expect(tenth.json).toMatchObject({ outcome: "refused", reason: "cap-reached" });
    expect(t.reviewer.prompts).toHaveLength(2);
  });

  test("a refused attempt with no verdict charges nothing", async () => {
    const t = await setup();
    await t.verified(["a"]);
    const before = JSON.stringify(t.budgetNow());
    const res = await t.review();
    expect(res.json).toMatchObject({ outcome: "refused", reason: "no-verify-pass" });
    expect(JSON.stringify(t.budgetNow())).toBe(before);
    expect(t.rows()).toBe(0);
    expect(t.reviewer.prompts).toHaveLength(0);
  });

  test("a rebase of the second repo only: one rebase round per call; a carried PASS is free", async () => {
    const t = await setup();
    await t.verified();
    expect((await t.review()).json).toMatchObject({ verdict: "PASS", round: 1, budget: "normal" });
    const old = await t.unionKey();
    // The default branch of repo b moves and the card branch of repo b is rebased on it.
    const b = t.trees.b;
    b.repo.write("other.txt", "moved\n");
    await b.repo.commitAll("main moves");
    await b.git("rebase", "-q", "main");
    const rebased = await t.unionKey();
    expect(rebased.base).not.toBe(old.base);
    // The unchanged patch carries its PASS to the new key, and no budget is charged.
    expect(t.withStore((s) => s.carryReview(t.CARD, old, rebased))).toBe(true);
    expect(t.withStore((s) => s.reviewPassed(t.CARD, rebased.base, rebased.tree))).toBe(true);
    expect(t.budgetNow()).toMatchObject({ rounds_used: 1, rebase_rounds_used: 0 });
    // A later change in repo b is reviewed on the rebase budget: one round for the one call.
    t.reviewer.respond = () => ok({ message: FAIL, usage: null });
    await b.commit("src/b.ts", "export const from = 3;\n");
    await t.verified(["b"]);
    const next = await t.review();
    expect(next.json).toMatchObject({ outcome: "verdict", round: 1, budget: "rebase" });
    expect(t.budgetNow()).toMatchObject({ rounds_used: 1, rebase_rounds_used: 1 });
    expect(t.reviewer.prompts).toHaveLength(2);
  });
});

describe("devd review raise-cap for a card of two repos, on HQ", () => {
  test("a change in the second repo that no scope names refuses the raise", async () => {
    const t = await setup(SCOPE("a/**"));
    const refused = await t.raise();
    expect(refused.code).toBe(EXIT_REVIEW_CAP_REACHED);
    expect(refused.err).toContain("refused scope-mismatch");
    expect(refused.err).toContain("b/src/b.ts");
    expect(refused.err).not.toContain("a/src/a.ts");
    expect(t.budgetNow().cap_extra).toBe(0);
    // With a scope for each repo the same branches pass.
    const both = SCOPE("a/**", "b/**");
    t.tracker.put(t.CARD, "Todo", "Change v", both);
    t.withStore((s) => specPass(s, t.CARD, both, 2));
    const raised = await t.raise();
    expect(raised.err).toBe("");
    expect(raised.code).toBe(EXIT_OK);
    expect(t.budgetNow().cap_extra).toBe(3);
  });

  test("a --part flag on HQ does not replace the repos of the card", async () => {
    const t = await setup(SCOPE("a/**"));
    const res = await t.raise("--part", `a=${t.trees.a.dir}`);
    expect(res.code).toBe(EXIT_REVIEW_CAP_REACHED);
    expect(res.err).toContain("b/src/b.ts");
    expect(t.budgetNow().cap_extra).toBe(0);
  });

  test("a scope without the repo prefix does not cover the file of either repo", async () => {
    const t = await setup(SCOPE("src/**"));
    const refused = await t.raise();
    expect(refused.code).toBe(EXIT_REVIEW_CAP_REACHED);
    expect(refused.err).toContain("a/src/a.ts");
    expect(refused.err).toContain("b/src/b.ts");
  });

  test("a member worktree off the card branch refuses the raise; it is not skipped", async () => {
    const t = await setup();
    await t.trees.b.git("checkout", "-q", "-b", "elsewhere");
    const res = await t.raise();
    expect(res.code).toBe(EXIT_FAIL);
    expect(res.err).toContain("refused scope-unreadable");
    expect(res.err).toContain("the review cap was not changed");
    expect(t.budgetNow().cap_extra).toBe(0);
  });

  test("a member with no recorded worktree refuses the raise", async () => {
    const t = await setup();
    t.withStore((s) => s.deleteWorktree(t.CARD, "hq", "b"));
    const res = await t.raise();
    expect(res.code).not.toBe(EXIT_OK);
    expect(res.err).toContain(`${t.CARD} has no worktree for repo b on hq`);
    expect(res.err).toContain("so the scope cannot be checked");
    expect(t.budgetNow().cap_extra).toBe(0);
  });
});

/**
 * The HQ manager and a worker that holds both worktrees of the card. HQ recorded them on
 * the worker; the manager sends them, and the worker reads both and asks HQ.
 */
async function world(text: string) {
  const CARD = SESSION_ENV.DEVD_CARD;
  const clock = new FakeClock(1_800_000_000_000);
  const hq = new HqWorld(clock);
  // The worker reaches HQ over its key: HQ's entry point runs with SSH_ORIGINAL_COMMAND set.
  hq.workerKey = true;
  const trees = await pair(CARD);
  hq.store((s) => {
    const keys: readonly Key[] = ["a", "b"];
    const set = s.setCardRepos(
      CARD,
      keys.map((k) => ({ repo_key: k, clone_root: trees[k].repo.dir })),
    );
    if (!set.ok) throw new Error(set.error.kind);
    for (const k of keys)
      s.recordWorktree({
        card_id: CARD,
        machine: "w1",
        path: trees[k].dir,
        branch: `devd/${CARD}`,
        created_at: 1,
        repo_key: k,
      });
    specPass(s, CARD, text);
  });
  const tracker = new FakeTracker([{ id: "s", name: "In Progress" }]);
  tracker.put(CARD, "In Progress", "t", text);
  const workerHome = homeWith({
    hq: HQ_SSH,
    connections: {
      one: { kind: "linear", workspace: "w", team: "MOX", api_key_env: "K", states: STATES },
    },
    projects: { devd: { repo: "/nonexistent", connection: "one" } },
  });
  // A worker holds no tracker key; it reads the card text its session saved.
  {
    const opened = Store.open(join(workerHome, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.saveCardText({
      card_id: LinearId.parse(CARD),
      connection: "one",
      title: "t",
      description: text,
      saved_at: 1,
    });
    opened.value.close();
  }
  let out = "";
  let errText = "";
  const calls: string[][] = [];
  /** Runs the real router on the worker, as the forward from HQ does. */
  const runOnWorker = async (argv: readonly string[], env: Record<string, string> = {}) => {
    let wout = "";
    let werr = "";
    const worker: CliDeps = {
      ...depsFor(
        { home: workerHome, clock, env: { K: "key", ...env }, transport: hq },
        (t) => {
          wout += t;
        },
        (t) => {
          werr += t;
        },
      ),
      tracker: fakeFactory({ one: tracker }).factory,
    };
    const code = await main(argv.slice(argv.indexOf("devd") + 1), worker);
    return ran(code, wout, werr);
  };
  const toWorker: Transport = {
    exec: async (machine, argv, opts) => {
      calls.push([machine, ...argv]);
      stdins.push(opts.stdin);
      const sent = remoteCall(argv, opts.stdin);
      return await runOnWorker(argv, { ...sent.env, DEVD_SESSION_SECRET: sent.secret });
    },
  };
  const manager: CliDeps = depsFor(
    { home: hq.home, clock, env: {}, transport: toWorker },
    (t) => {
      out += t;
    },
    (t) => {
      errText += t;
    },
  );
  const raise = async () => ({ code: await main(["review", "raise-cap", CARD], manager) });
  const stdins: (string | undefined)[] = [];
  /** A call on the worker itself, not one that HQ forwarded. */
  const onWorker = (...flags: string[]) => {
    // The run holds a valid key of the card, as HQ's own forward does.
    const key = hq.store((s) => address.issueHqKey(s, CARD));
    return runOnWorker(["devd", "review", "raise-cap", CARD, ...flags], {
      DEVD_HQ_KEY: key.key,
      DEVD_SESSION_SECRET: key.secret,
    });
  };
  const capExtra = () => hq.store((s) => s.reviewBudget(CARD).cap_extra);
  return {
    CARD,
    trees,
    calls,
    stdins,
    hq,
    runOnWorker,
    raise,
    onWorker,
    capExtra,
    out: () => out,
    err: () => errText,
  };
}

describe("devd review raise-cap for a card of two repos, through the worker", () => {
  test("HQ sends every worktree; a change in the second repo out of scope refuses", async () => {
    const w = await world(SCOPE("a/**"));
    expect((await w.raise()).code).toBe(EXIT_REVIEW_CAP_REACHED);
    expect(w.calls.map((c) => c[0])).toEqual(["w1"]);
    expect(w.calls[0]?.slice(-4)).toEqual([
      "--part",
      `a=${w.trees.a.dir}`,
      "--part",
      `b=${w.trees.b.dir}`,
    ]);
    expect(w.calls[0]).not.toContain("--cwd");
    expect(w.err()).toContain("refused scope-mismatch");
    expect(w.err()).toContain("b/src/b.ts");
    expect(w.err()).not.toContain("a/src/a.ts");
    expect(w.capExtra()).toBe(0);
  });

  test("with every change in scope the worker read raises the cap on HQ", async () => {
    const w = await world(SCOPE("a/**", "b/**"));
    expect((await w.raise()).code).toBe(EXIT_OK);
    expect(w.err()).toBe("");
    expect(w.capExtra()).toBe(3);
  });

  test("a worker call that names one repo of two: HQ does not raise the cap", async () => {
    const w = await world(SCOPE("a/**"));
    const { a } = w.trees;
    for (const flags of [
      ["--part", `a=${a.dir}`],
      ["--cwd", a.dir],
      // Both keys, but the worktree of repo a in the place of the worktree of repo b.
      ["--part", `a=${a.dir}`, "--part", `b=${a.dir}`],
    ]) {
      const res = await w.onWorker(...flags);
      expect(res.value.exitCode).toBe(EXIT_FAIL);
      expect(res.value.stderr).toContain("refused scope-unreadable");
    }
    expect(w.capExtra()).toBe(0);
  });

  test("a member worktree the worker cannot read refuses the raise", async () => {
    const w = await world(SCOPE("a/**", "b/**"));
    await w.trees.b.git("checkout", "-q", "-b", "elsewhere");
    expect((await w.raise()).code).toBe(EXIT_FAIL);
    expect(w.err()).toContain("refused scope-unreadable");
    expect(w.capExtra()).toBe(0);
  });

  test("the argv sent to the worker holds the HQ key and no session id; the secret is on stdin only", async () => {
    const w = await world(SCOPE("a/**", "b/**"));
    expect((await w.raise()).code).toBe(EXIT_OK);
    const sent = w.calls[0] ?? [];
    expect(sent.some((word) => word.startsWith("DEVD_HQ_KEY=k"))).toBe(true);
    expect(sent.some((word) => word.includes("DEVD_SESSION_ID"))).toBe(false);
    const secret = (w.stdins[0] ?? "").trim();
    expect(secret).not.toBe("");
    expect(sent.join(" ")).not.toContain(secret);
    // The cap rose over the key: HQ's own entry point took the worker's `raiseCap` as the key's.
    expect(w.capExtra()).toBe(3);
    expect(w.hq.calls.some((c) => c.argv.includes("raiseCap"))).toBe(true);
  });

  test("on a worker with no session and no key, raise-cap says to run it on HQ and calls nothing", async () => {
    const w = await world(SCOPE("a/**", "b/**"));
    const res = await w.runOnWorker(["devd", "review", "raise-cap", w.CARD]);
    expect(res.value.exitCode).toBe(2);
    expect(res.value.stderr).toContain(
      "devd review raise-cap: run it on HQ; HQ runs it on this worker when the worktree is here",
    );
    expect(w.hq.calls).toEqual([]);
    expect(w.capExtra()).toBe(0);
  });
});
