/**
 * Landing a card of two repositories, each with its own remote: nothing is pushed before
 * every repo passes the gate and the rebase; a landing of one repo holds while the other
 * does not land; the card lands once, when both have.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reviewRequest } from "../../../src/cli/review.ts";
import { hqPastLanding } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { cardKeyOf } from "../../../src/gates/review/card-key.ts";
import { readChanges } from "../../../src/gates/review/change.ts";
import { runReview } from "../../../src/gates/review/gate.ts";
import { type LandedLedger, localLedger } from "../../../src/ship/ledger.ts";
import { SHIP_DEADLINE_MS, shipCard } from "../../../src/ship/ship.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import { type GitRunner, gitRunner } from "../../../src/vcs/git.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { budget } from "../../helpers/budget.ts";
import { joinRepos, type TestPart, unionKey } from "../../helpers/card-key.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ShipRepo, storeReview } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// Each test makes two repos (about twenty git commands, thirty with a repair) and makes at
// most four ship calls.
setDefaultTimeout(budget({ git: 40, calls: 4, callMs: SHIP_DEADLINE_MS }));

const STATES = [
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
  { id: "s-todo", name: "Todo" },
];

const CONFIG: Config = {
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

const CARD = CardId.parse("A-1");
const SCORE = {
  scope: 5,
  scope_reason: "only the two files",
  simplicity: 4,
  simplicity_reason: "short",
  test_quality: 3,
  test_quality_reason: "no test",
};
const STAGES: readonly ("static" | "full")[] = ["static", "full"];

/** Card A-1 of repos a and b. Each repo has its own remote; the repos in `commits` get a commit. */
async function setup(commits: readonly ("a" | "b")[] = ["a", "b"]) {
  const root = lastingTempDir("devd-ship-landings-", () => {});
  const repo = await ShipRepo.create({}, root);
  repo.config({ ship_mode: "direct" });
  const dirs = { a: repo.dir, b: join(root, "repo-b") };
  const remotes = { a: repo.remote, b: join(root, "remote-b.git") };
  const otherB = join(root, "other-b");
  cpSync(repo.dir, dirs.b, { recursive: true });
  cpSync(repo.remote, remotes.b, { recursive: true });
  cpSync(repo.other, otherB, { recursive: true });
  for (const dir of [dirs.b, otherB])
    await repo.gitIn(dir, ["remote", "set-url", "origin", remotes.b]);
  if (commits.includes("a"))
    await repo.commit({ "src/greet.ts": "export const greet = 1;\n" }, "Add the greeting", dirs.a);
  if (commits.includes("b"))
    await repo.commit({ "src/part.ts": "export const part = 2;\n" }, "Add the part", dirs.b);
  type Key = "a" | "b";
  const part = async (key: Key): Promise<TestPart> => ({
    key,
    dir: dirs[key],
    ...(await repo.key(dirs[key])),
  });
  const parts = async () => [await part("a"), await part("b")];
  const clock = new SupervisedClock(10_000);
  const opened = Store.open(join(repo.home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  joinRepos(store, "A-1", await parts());
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "In Progress", "Greet the user", "Say hello.");
  const open = openConnection(
    CONFIG,
    "p1",
    { DEVD_TEST_KEY_ONE: "sentinel-value-one" },
    fakeFactory({ one: tracker }).factory,
  );
  if (!open.ok) throw new Error(open.error.kind);
  const connection = open.value;
  const logger = new MemoryLogger(clock);
  const deadline = new FakeClock(0);
  const judge = new FakeReviewer(() => ok({ message: JSON.stringify(SCORE), usage: null }));
  const reviewer = new FakeReviewer(() =>
    ok({ message: JSON.stringify({ verdict: "PASS", findings: [] }), usage: null }),
  );
  const hosts = {
    a: new FakeCodeHost(remotes.a, clock),
    b: new FakeCodeHost(remotes.b, clock),
  };
  const realGit = gitRunner({ clock, logger, env: repo.env() });
  /** Every `git push` any ship call ran, by the directory it ran in. */
  const pushes: string[] = [];
  const counting: GitRunner = (req) => {
    if (req.args[0] === "push") pushes.push(req.cwd);
    return realGit(req);
  };
  type Opts = {
    git?: GitRunner;
    repos?: Record<string, string>;
    deadlineMs?: number;
    ledger?: LandedLedger;
    /** The call's deadline runs on real time: a wait for a lock is a real wait. */
    realTime?: boolean;
  };
  async function ship(from: Key = "a", opts: Opts = {}) {
    const repos = opts.repos === undefined ? {} : { repos: opts.repos };
    const outcome = await shipCard(
      { card: LinearId.parse("A-1"), cwd: dirs[from], repo: "example-handle2/one", ...repos },
      {
        store,
        clock,
        logger,
        git: opts.git ?? counting,
        ...(opts.ledger === undefined ? {} : { ledger: opts.ledger }),
        host: (at) => (at.cwd.startsWith(dirs.b) ? hosts.b : hosts.a),
        judge: { model: judge.model, make: () => judge },
        tracker: connection,
        lockDir: join(repo.home, "locks"),
        deadlineMs: opts.deadlineMs ?? SHIP_DEADLINE_MS,
        ...(opts.realTime ? {} : { startDeadline: (ms: number) => clockDeadline(deadline, ms) }),
      },
    );
    return outcome.kind === "refused"
      ? { kind: outcome.kind, code: outcome.refusal.code, text: JSON.stringify(outcome.refusal) }
      : { kind: outcome.kind, code: "", text: "" };
  }
  /** Stores a PASS of both verify stages for the current key of repo `key`. */
  async function verified(key: Key) {
    const at = await part(key);
    const result = VerifyResult.parse({
      card_id: "A-1",
      base_commit: at.base,
      head_commit: at.base,
      tree_id: at.tree,
      passed: true,
      error_code: null,
      detail: null,
      class: "no_behaviour",
      reason: "a test fixture",
      fix_check: null,
      base_outcomes: null,
      head_outcomes: null,
      attempt: 1,
      duration_ms: 10,
      verified_at: 500,
    });
    const row = {
      card_id: CARD,
      base_commit: at.base,
      tree_id: at.tree,
      passed: true,
      verified_at: 500,
      result,
    };
    for (const stage of STAGES) store.putVerification(row, stage, key);
  }
  /** Both repos verified and the card reviewed, at the current keys. */
  async function passed() {
    await verified("a");
    await verified("b");
    storeReview(store, "A-1", unionKey(await parts()), "PASS");
  }
  /**
   * What the real review reads now (the request of `devd review`), and the key ship asks a
   * PASS for (`cardKeyOf`). The review can pass the card only when its change is not empty
   * and its key is the ship key.
   */
  async function reviewable() {
    const deps = { clock, logger };
    const request = await reviewRequest(
      store,
      LinearId.parse("A-1"),
      { repo: undefined, cwd: dirs.a, base: undefined },
      deps,
    );
    if (!request.ok || request.value.key === undefined) throw new Error("no review key");
    const read = await readChanges(request.value.key, deps);
    const ship = await cardKeyOf(store, "A-1", deps);
    if (!ship.ok || ship.value === null) throw new Error("no card key");
    return {
      read: read.ok ? { base: read.value.baseCommit, tree: read.value.headTree } : read.error.kind,
      ship: { base: ship.value.baseCommit, tree: ship.value.headTree },
    };
  }
  /** One real review of the card from the worktree of repo a, by a reviewer that passes it. */
  async function review() {
    const deps = { clock, logger };
    const request = await reviewRequest(
      store,
      LinearId.parse("A-1"),
      { repo: undefined, cwd: dirs.a, base: undefined },
      deps,
    );
    if (!request.ok) throw new Error(request.error);
    const outcome = await runReview(request.value, {
      ...deps,
      store,
      reviewer,
      verifyResults: { find: () => null },
      lockDir: join(repo.home, "locks"),
      readCard: async () =>
        ok({
          id: "A-1",
          title: "Greet the user",
          description:
            "Say hello.\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: works\n",
        }),
    });
    if (!outcome.ok) throw new Error(outcome.error.kind);
    return outcome.value;
  }
  const head = (key: Key) => repo.gitIn(dirs[key], ["rev-parse", "HEAD"]);
  const main = (key: Key) => repo.gitIn(remotes[key], ["rev-parse", "refs/heads/main"]);
  /** The remote of repo `key` refuses every push until the returned function runs. */
  function rejectPushesTo(key: Key) {
    const hooks = join(remotes[key], "hooks");
    mkdirSync(hooks, { recursive: true });
    const hook = join(hooks, "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho no pushes now >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    return () => renameSync(hook, `${hook}.off`);
  }
  /** A teammate lands a commit on the main of repo b's remote. */
  async function moveMainOfB() {
    await repo.gitIn(otherB, ["checkout", "-q", "main"]);
    await repo.gitIn(otherB, ["pull", "-q", "--ff-only", "origin", "main"]);
    await repo.commit({ "TEAM.md": "a teammate's change\n" }, "Add a teammate's change", otherB);
    await repo.gitIn(otherB, ["push", "-q", "origin", "main"]);
  }
  const landings = () =>
    store.repoLandings("A-1").map((l) => ({ repo: l.repo_key, merged: l.merged_at !== null }));
  const landedEvents = () => store.eventsOfKind("card.landed").length;
  const state = async () => {
    const card = await tracker.card(LinearId.parse("A-1"));
    if (!card.ok) throw new Error(card.error.kind);
    return card.value.state.name;
  };
  /** The ledger of another machine (HQ), with a store of its own. */
  function hq() {
    const other = Store.open(join(repo.home, "hq.db"), clock);
    if (!other.ok) throw new Error(other.error.kind);
    return localLedger(other.value);
  }
  return {
    hq,
    clock,
    repo,
    dirs,
    remotes,
    realGit,
    pushes,
    tracker,
    judge,
    hosts,
    store,
    ship,
    passed,
    verified,
    head,
    main,
    part,
    rejectPushesTo,
    moveMainOfB,
    landings,
    landedEvents,
    state,
    reviewable,
    review,
    reviewer,
  };
}

test.concurrent("both repos pass: each remote gets its commit, the card lands once", async () => {
  const t = await setup();
  await t.passed();
  // The ship runs in the worktree of the second repo: the repos still land in the card's order.
  expect((await t.ship("b")).kind).toBe("merged");
  expect(await t.main("a")).toBe(await t.head("a"));
  expect(await t.main("b")).toBe(await t.head("b"));
  expect(t.landings()).toEqual([
    { repo: "a", merged: true },
    { repo: "b", merged: true },
  ]);
  expect(t.landedEvents()).toBe(1);
  expect(t.store.landingCommit(CARD)).toBe(await t.head("a"));
  expect(await t.state()).toBe("In Review");
  // A repeat writes nothing more.
  expect((await t.ship("a")).kind).toBe("merged");
  expect(t.landedEvents()).toBe(1);
});

test.concurrent("repo b has no verify result: nothing is pushed to repo a", async () => {
  const t = await setup();
  const before = await t.main("a");
  await t.verified("a");
  const res = await t.ship();
  expect(res).toMatchObject({ kind: "refused", code: "no-verify-pass" });
  expect(await t.main("a")).toBe(before);
  expect(t.landings()).toEqual([]);
});

test.concurrent("the push of repo b is rejected: repo a stays landed, the card lands on the repeat", async () => {
  const t = await setup();
  await t.passed();
  const allow = t.rejectPushesTo("b");
  const first = await t.ship();
  expect(first).toMatchObject({ kind: "refused", code: "push-rejected" });
  expect(first.text).toContain("repo b");
  expect(await t.main("a")).toBe(await t.head("a"));
  expect(t.landings()).toEqual([
    { repo: "a", merged: true },
    { repo: "b", merged: false },
  ]);
  expect(t.store.getCard(CARD)?.merge_time ?? null).toBeNull();
  expect(t.landedEvents()).toBe(0);
  expect(await t.state()).toBe("In Progress");
  allow();
  // The results of repo a were stored at the base it landed from: they still hold.
  expect((await t.ship()).kind).toBe("merged");
  expect(await t.main("b")).toBe(await t.head("b"));
  expect(t.landedEvents()).toBe(1);
  expect(await t.state()).toBe("In Review");
});

test.concurrent("the main of repo b moved: both rebase steps run before any push", async () => {
  const t = await setup();
  await t.passed();
  const before = await t.main("a");
  await t.moveMainOfB();
  expect((await t.ship()).kind).toBe("rebased");
  expect(await t.main("a")).toBe(before);
  expect(t.landings()).toEqual([]);
  // The review moved to the key of both repos after the rebase: only verify of b is owed.
  await t.verified("b");
  expect((await t.ship()).kind).toBe("merged");
  expect(await t.main("a")).toBe(await t.head("a"));
  expect(await t.main("b")).toBe(await t.head("b"));
});

test.concurrent("a push of repo a whose result was never stored: read from the remote", async () => {
  const t = await setup();
  await t.passed();
  const a = await t.part("a");
  const head = await t.head("a");
  t.store.recordRepoLanding({
    card_id: "A-1",
    repo_key: "a",
    repo: "a",
    commit_sha: head,
    base_commit: a.base,
    head_tree: a.tree,
    changed_files: 0,
    merged_at: null,
  });
  const allow = t.rejectPushesTo("b");
  // Nothing of repo a is in its remote: the stored row alone is not a landing.
  expect(await t.ship()).toMatchObject({ kind: "refused", code: "push-rejected" });
  expect(await t.main("a")).toBe(head);
  allow();
  expect((await t.ship()).kind).toBe("merged");
  expect(t.landedEvents()).toBe(1);
});

test.concurrent("a push the remote took, with a lost answer: no second push, the files are counted", async () => {
  const t = await setup();
  await t.passed();
  let lost = false;
  const lossy: GitRunner = async (req) => {
    if (req.args[0] !== "push" || lost) return t.realGit(req);
    lost = true;
    t.pushes.push(req.cwd);
    await t.realGit(req);
    return err("connection reset");
  };
  expect(await t.ship("a", { git: lossy })).toMatchObject({ kind: "refused" });
  expect(await t.main("a")).toBe(await t.head("a"));
  expect(t.landings()).toEqual([{ repo: "a", merged: false }]);
  expect((await t.ship()).kind).toBe("merged");
  // One push of repo a (the lost one) and one of repo b.
  expect(t.pushes).toHaveLength(2);
  expect(t.store.repoLandings("A-1").map((l) => l.changed_files)).toEqual([1, 1]);
  expect(t.landedEvents()).toBe(1);
});

test.concurrent("the worktree of repo b belongs to another repository: nothing is pushed", async () => {
  const t = await setup();
  await t.passed();
  const before = [await t.main("a"), await t.main("b")];
  // The project names the repository of a for both keys: the worktree of b is not its checkout.
  const res = await t.ship("a", { repos: { a: t.dirs.a, b: t.dirs.a } });
  expect(res).toMatchObject({ kind: "refused", code: "repo-config" });
  expect(res.text).toContain("does not belong to the task's selected repository");
  expect([await t.main("a"), await t.main("b")]).toEqual(before);
  expect(t.pushes).toHaveLength(0);
  expect(t.landings()).toEqual([]);
  // The same check on the worktree the ship runs in.
  const own = await t.ship("b", { repos: { a: t.dirs.a, b: t.dirs.a } });
  expect(own).toMatchObject({ kind: "refused", code: "repo-config" });
  expect((await t.ship("a", { repos: { a: t.dirs.a, b: t.dirs.b } })).kind).toBe("merged");
});

test.concurrent("the judge reads the diffs of both repos once", async () => {
  const t = await setup();
  await t.passed();
  expect((await t.ship()).kind).toBe("merged");
  expect((await t.ship()).kind).toBe("merged");
  expect(t.judge.prompts).toHaveLength(1);
  const prompt = t.judge.prompts[0] ?? "";
  expect(prompt).toContain("# Repository a\n");
  expect(prompt).toContain("export const greet = 1;");
  expect(prompt).toContain("# Repository b\n");
  expect(prompt).toContain("export const part = 2;");
});

test.concurrent("the tracker move fails after both landings: the repeat only moves the card", async () => {
  const t = await setup();
  await t.passed();
  t.tracker.failOps.add("setState");
  expect((await t.ship()).kind).toBe("refused");
  expect(t.landedEvents()).toBe(1);
  expect(await t.state()).toBe("In Progress");
  t.tracker.failOps.delete("setState");
  expect((await t.ship()).kind).toBe("merged");
  expect(await t.state()).toBe("In Review");
  expect(t.landedEvents()).toBe(1);
  expect(t.landings()).toHaveLength(2);
  expect(t.judge.prompts).toHaveLength(1);
});

test.concurrent("two ship calls at once: each repo is pushed once, the card lands once", async () => {
  const t = await setup();
  await t.passed();
  // On the shared virtual clock the waiting call would spend the deadline of both calls.
  const both = await Promise.all([
    t.ship("a", { realTime: true }),
    t.ship("b", { realTime: true }),
  ]);
  expect(both.map((r) => r.kind)).toContain("merged");
  expect((await t.ship()).kind).toBe("merged");
  expect(t.pushes.filter((dir) => dir.startsWith(t.dirs.b))).toHaveLength(1);
  expect(t.pushes).toHaveLength(2);
  expect(await t.main("a")).toBe(await t.head("a"));
  expect(await t.main("b")).toBe(await t.head("b"));
  expect(t.landedEvents()).toBe(1);
  expect(t.landings()).toEqual([
    { repo: "a", merged: true },
    { repo: "b", merged: true },
  ]);
});

test.concurrent("a ship call while another holds a push: it waits, and pushes nothing", async () => {
  const t = await setup();
  await t.passed();
  const held = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const holding: GitRunner = async (req) => {
    if (req.args[0] !== "push") return t.realGit(req);
    t.pushes.push(req.cwd);
    reached.resolve();
    await held.promise;
    return t.realGit(req);
  };
  const first = t.ship("a", { git: holding });
  await reached.promise;
  // The second call waits for the lock until its deadline, then it is refused before it pushes.
  // The deadline also covers the git reads before the lock, which are slow on a loaded host.
  const second = await t.ship("b", { deadlineMs: 5000 });
  expect(second).toMatchObject({ kind: "refused", code: "busy" });
  expect(t.pushes).toHaveLength(1);
  held.resolve();
  expect((await first).kind).toBe("merged");
  expect(t.pushes).toHaveLength(2);
  expect(t.landedEvents()).toBe(1);
});

test.concurrent("repo b ships by PR, repo a directly: each repo uses its own mode", async () => {
  const t = await setup();
  t.repo.config({ ship_mode: "pr" }, t.dirs.b);
  await t.passed();
  const res = await t.ship();
  expect(res.text).toBe("");
  expect(res.kind).toBe("merged");
  expect(await t.main("a")).toBe(await t.head("a"));
  expect(t.hosts.a.calls.map((c) => c.op)).not.toContain("openPr");
  expect(t.hosts.b.calls.map((c) => c.op)).toContain("openPr");
  expect(t.hosts.b.calls.map((c) => c.op)).toContain("merge");
  expect(t.landings()).toEqual([
    { repo: "a", merged: true },
    { repo: "b", merged: true },
  ]);
  expect(t.landedEvents()).toBe(1);
});

test("a merged PR with no merge commit yet waits: nothing is prepared or pushed again", async () => {
  const t = await setup();
  t.repo.config({ ship_mode: "pr" }, t.dirs.b);
  await t.passed();
  const branch = await t.repo.gitIn(t.dirs.b, ["rev-parse", "--abbrev-ref", "HEAD"]);
  t.hosts.b.holdMergeCommit(branch);
  expect((await t.ship()).kind).toBe("ci-pending");
  const head = await t.head("b");
  const pushes = t.pushes.length;
  // A teammate's commit on main: a ship that prepared repo b again would rebase it.
  await t.moveMainOfB();
  const again = await t.ship();
  expect(again.text).toBe("");
  expect(again.kind).toBe("ci-pending");
  expect(await t.head("b")).toBe(head);
  expect(t.pushes.length).toBe(pushes);
  expect(t.hosts.b.count("openPr")).toBe(1);
  expect(t.landings()).toEqual([
    { repo: "a", merged: true },
    { repo: "b", merged: false },
  ]);
  expect(t.landedEvents()).toBe(0);
  t.hosts.b.releaseMergeCommit(branch);
  expect((await t.ship()).kind).toBe("merged");
  expect(await t.head("b")).toBe(head);
  expect(t.pushes.length).toBe(pushes);
  expect(t.hosts.b.count("openPr")).toBe(1);
  expect(t.landings()).toEqual([
    { repo: "a", merged: true },
    { repo: "b", merged: true },
  ]);
  expect(t.landedEvents()).toBe(1);
});

test("a call that ended after HQ stored the merge of repo a: the next call lands repo b", async () => {
  const t = await setup();
  await t.passed();
  const ledger = t.hq();
  // The first call ends between the write of the merge on HQ and the write on this machine.
  const ending: LandedLedger = {
    ...ledger,
    recordRepoLanding: async (row) => {
      const saved = await ledger.recordRepoLanding(row);
      if (row.merged_at !== null) throw new Error("the call ended here");
      return saved;
    },
  };
  await expect(t.ship("a", { ledger: ending })).rejects.toThrow("the call ended here");
  expect(await t.main("a")).toBe(await t.head("a"));
  expect(t.landings()).toEqual([{ repo: "a", merged: false }]);
  const res = await t.ship("a", { ledger });
  expect(res.text).toBe("");
  expect(res.kind).toBe("merged");
  expect(await t.main("b")).toBe(await t.head("b"));
  expect(t.landings()).toEqual([
    { repo: "a", merged: true },
    { repo: "b", merged: true },
  ]);
  expect(t.pushes.length).toBe(2);
});

test("repo b lands again and the call ends before the landing record: the next call adds one card.landed", async () => {
  const t = await setup();
  const keyA = await t.part("a");
  await t.passed();
  expect((await t.ship()).kind).toBe("merged");
  expect(t.landedEvents()).toBe(1);
  t.clock.advance(60_000);
  await t.repo.commit({ "src/part.ts": "export const part = 5;\n" }, "Fix the part", t.dirs.b);
  await t.verified("b");
  storeReview(t.store, "A-1", unionKey([keyA, await t.part("b")]), "PASS");
  const local = localLedger(t.store);
  let ended = false;
  const ending: LandedLedger = {
    ...local,
    finishLanding: async (landing) => {
      if (!ended) {
        ended = true;
        throw new Error("the call ended here");
      }
      return local.finishLanding(landing);
    },
  };
  // The push of repo b succeeded; the call ends before it writes the landing record.
  await expect(t.ship("a", { ledger: ending })).rejects.toThrow("the call ended here");
  expect(await t.main("b")).toBe(await t.head("b"));
  expect(t.landedEvents()).toBe(1);
  expect((await t.ship("a", { ledger: ending })).kind).toBe("merged");
  const events = t.store.eventsOfKind("card.landed").map((e) => e.data.seq);
  expect(events).toEqual([1, 2]);
  expect((await t.ship("a", { ledger: ending })).kind).toBe("merged");
  expect(t.landedEvents()).toBe(2);
});

test.concurrent("only repo a has a commit: repo a lands, repo b gets a row at its base", async () => {
  const t = await setup(["a"]);
  const mainB = await t.main("b");
  // The real review reads repo a's change at the key ship asks for.
  const keys = await t.reviewable();
  expect(keys.read).toEqual(keys.ship);
  await t.passed();
  const res = await t.ship();
  expect(res.text).toBe("");
  expect(res.kind).toBe("merged");
  expect(await t.main("a")).toBe(await t.head("a"));
  expect(await t.main("b")).toBe(mainB);
  expect(t.landings()).toEqual([
    { repo: "a", merged: true },
    { repo: "b", merged: true },
  ]);
  const rowB = t.store.repoLandings("A-1")[1];
  expect(rowB?.commit_sha).toBe(await t.head("b"));
  expect(rowB?.base_commit).toBe(await t.head("b"));
  expect(rowB?.changed_files).toBe(0);
  expect(t.store.landingCommit(CARD)).toBe(await t.head("a"));
  expect(t.landedEvents()).toBe(1);
  expect(await t.state()).toBe("In Review");
  expect(t.pushes).toEqual([t.dirs.a]);
  expect(t.judge.prompts).toHaveLength(1);
  expect(t.judge.prompts[0]).toContain("# Repository a\n");
  expect(t.judge.prompts[0]).not.toContain("# Repository b\n");
  // A repeat writes nothing more.
  expect((await t.ship()).kind).toBe("merged");
  expect(t.landedEvents()).toBe(1);
  expect(t.pushes).toHaveLength(1);
});

test.concurrent("only repo b has a commit: the card's landing is the base of repo a", async () => {
  const t = await setup(["b"]);
  const mainA = await t.main("a");
  await t.passed();
  const res = await t.ship();
  expect(res.text).toBe("");
  expect(res.kind).toBe("merged");
  expect(await t.main("b")).toBe(await t.head("b"));
  expect(await t.main("a")).toBe(mainA);
  const rowA = t.store.repoLandings("A-1")[0];
  expect(rowA?.commit_sha).toBe(await t.head("a"));
  expect(rowA?.base_commit).toBe(await t.head("a"));
  expect(t.store.landingCommit(CARD)).toBe(await t.head("a"));
  expect(t.pushes).toEqual([t.dirs.b]);
  expect(t.landedEvents()).toBe(1);
});

test.concurrent("neither repo has a commit: the card refuses empty", async () => {
  const t = await setup([]);
  await t.passed();
  const res = await t.ship();
  expect(res).toMatchObject({ kind: "refused", code: "empty" });
  expect(res.text).toContain("no repo of the card has a commit");
  expect(t.pushes).toHaveLength(0);
  expect(t.landings()).toEqual([]);
  expect(t.landedEvents()).toBe(0);
  expect(t.store.getCard(CARD)?.merge_time ?? null).toBeNull();
});

test.concurrent("a repo with no commit still needs its verify result", async () => {
  const t = await setup(["a"]);
  await t.verified("a");
  storeReview(t.store, "A-1", unionKey([await t.part("a"), await t.part("b")]), "PASS");
  const res = await t.ship();
  expect(res).toMatchObject({ kind: "refused", code: "no-verify-pass" });
  expect(res.text).toContain("repo b");
  expect(t.pushes).toHaveLength(0);
  expect(t.landings()).toEqual([]);
});

/** Both repos land; then main of b moves, repo b follows it with no commit, repo a gets a repair. */
async function repaired() {
  const t = await setup();
  await t.passed();
  expect((await t.ship()).kind).toBe("merged");
  const first = { a: await t.head("a"), b: await t.head("b") };
  const mergeTime = t.store.getCard(CARD)?.merge_time ?? null;
  // The repair lands later than the first landing.
  t.clock.advance(60_000);
  await t.moveMainOfB();
  await t.repo.gitIn(t.dirs.b, ["fetch", "-q", "origin"]);
  await t.repo.gitIn(t.dirs.b, ["reset", "-q", "--hard", "refs/remotes/origin/main"]);
  await t.repo.commit(
    { "src/greet.ts": "export const greet = 3;\n" },
    "Fix the greeting",
    t.dirs.a,
  );
  await t.passed();
  return { t, first, mergeTime };
}

test.concurrent("a repair in repo a after both landed, repo b moved with no commit: the card lands again", async () => {
  const { t, first, mergeTime } = await repaired();
  // The real review reads the repair at the key ship asks for.
  const keys = await t.reviewable();
  expect(keys.read).toEqual(keys.ship);
  const res = await t.ship();
  expect(res.text).toBe("");
  expect(res.kind).toBe("merged");
  const headA = await t.head("a");
  const headB = await t.head("b");
  expect(headA).not.toBe(first.a);
  expect(await t.main("a")).toBe(headA);
  // Nothing was pushed to b: its main is the teammate's commit.
  expect(await t.main("b")).toBe(headB);
  expect(t.pushes.filter((dir) => dir === t.dirs.b)).toHaveLength(1);
  const [rowA, rowB] = t.store.repoLandings("A-1");
  expect(rowA?.commit_sha).toBe(headA);
  expect(rowB?.commit_sha).toBe(headB);
  expect(rowB?.base_commit).toBe(headB);
  expect(t.store.landingCommit(CARD)).toBe(headA);
  expect(t.landedEvents()).toBe(2);
  expect(t.store.getCard(CARD)?.merge_time ?? null).toBe(mergeTime);
  // The closeout reads the branch of b as not past its landing; the first landing it is past.
  const past = hqPastLanding(t.realGit, () => {
    throw new Error("no worker in this test");
  });
  const branch = await t.repo.gitIn(t.dirs.b, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const at = { repo: t.dirs.b, branch, machine: "hq", cwd: t.dirs.b };
  expect(await past({ ...at, landing: rowB?.commit_sha ?? "" })).toBe(false);
  expect(await past({ ...at, landing: first.b })).toBe(true);
  // A repeat writes nothing more.
  expect((await t.ship()).kind).toBe("merged");
  expect(t.landedEvents()).toBe(2);
});

test.concurrent("a repair in repo a after both landed, repo b unchanged at its landed tree: review, verify and ship read one key", async () => {
  const t = await setup();
  await t.passed();
  expect((await t.ship()).kind).toBe("merged");
  const landedB = await t.head("b");
  t.clock.advance(60_000);
  await t.repo.commit(
    { "src/greet.ts": "export const greet = 3;\n" },
    "Fix the greeting",
    t.dirs.a,
  );
  // Only repo a is verified again; repo b keeps its results from before it landed.
  await t.verified("a");
  expect(await t.head("b")).toBe(landedB);
  const ship = await cardKeyOf(t.store, "A-1", {
    clock: t.clock,
    logger: new MemoryLogger(t.clock),
  });
  if (!ship.ok || ship.value === null) throw new Error("no card key");
  // The key with b's raw merge base (its landed commit) is not the key ship and verify read.
  const raw = unionKey([await t.part("a"), await t.part("b")]);
  expect(raw.base).not.toBe(ship.value.baseCommit);
  const outcome = await t.review();
  expect(outcome).toMatchObject({
    kind: "verdict",
    baseCommit: ship.value.baseCommit,
    headTree: ship.value.headTree,
  });
  // The review read only the repair: repo b's landed change is not in it.
  const [prompt = ""] = t.reviewer.prompts;
  expect(t.reviewer.prompts).toHaveLength(1);
  expect(prompt).toContain("a/src/greet.ts");
  expect(prompt).not.toContain("b/src/part.ts");
  // Full verify asks HQ for a PASS at the card key (verify.ts memberOf), and ship lands repo a.
  expect(t.store.reviewPassed("A-1", ship.value.baseCommit, ship.value.headTree)).toBe(true);
  const res = await t.ship();
  expect(res.text).toBe("");
  expect(res.kind).toBe("merged");
  expect(await t.main("a")).toBe(await t.head("a"));
});

test.concurrent("a repair push of repo a is rejected: repo b already has its row, the repeat lands", async () => {
  const { t, first } = await repaired();
  const allow = t.rejectPushesTo("a");
  expect(await t.ship()).toMatchObject({ kind: "refused", code: "push-rejected" });
  const rowB = t.store.repoLandings("A-1")[1];
  expect(rowB?.commit_sha).toBe(await t.head("b"));
  expect(rowB?.base_commit).toBe(await t.head("b"));
  expect(t.store.landingCommit(CARD)).toBe(first.a);
  allow();
  expect((await t.ship()).kind).toBe("merged");
  expect(t.store.landingCommit(CARD)).toBe(await t.head("a"));
  expect(t.landedEvents()).toBe(2);
});

test.concurrent("repo a lands, the push of b is rejected, then b drops its commit: the card lands", async () => {
  const t = await setup();
  await t.passed();
  // Repo a keeps the base it landed from in the card's key.
  const keyA = await t.part("a");
  const allow = t.rejectPushesTo("b");
  expect(await t.ship()).toMatchObject({ kind: "refused", code: "push-rejected" });
  allow();
  await t.repo.gitIn(t.dirs.b, ["reset", "-q", "--hard", "refs/remotes/origin/main"]);
  await t.verified("b");
  storeReview(t.store, "A-1", unionKey([keyA, await t.part("b")]), "PASS");
  const res = await t.ship();
  expect(res.text).toBe("");
  expect(res.kind).toBe("merged");
  const rowB = t.store.repoLandings("A-1")[1];
  expect(rowB?.commit_sha).toBe(await t.head("b"));
  expect(rowB?.base_commit).toBe(await t.head("b"));
  expect(rowB?.merged_at ?? null).not.toBeNull();
  expect(await t.main("b")).toBe(await t.head("b"));
  expect(t.store.landingCommit(CARD)).toBe(await t.head("a"));
  expect(t.landedEvents()).toBe(1);
});

test.concurrent("after both landed, repo b moves with no commit and repo a has none: b's row follows it", async () => {
  const t = await setup();
  await t.passed();
  const keyA = await t.part("a");
  expect((await t.ship()).kind).toBe("merged");
  const first = { a: await t.head("a"), b: await t.head("b") };
  t.clock.advance(60_000);
  await t.moveMainOfB();
  await t.repo.gitIn(t.dirs.b, ["fetch", "-q", "origin"]);
  await t.repo.gitIn(t.dirs.b, ["reset", "-q", "--hard", "refs/remotes/origin/main"]);
  await t.verified("b");
  storeReview(t.store, "A-1", unionKey([keyA, await t.part("b")]), "PASS");
  const res = await t.ship();
  expect(res.text).toBe("");
  expect(res.kind).toBe("merged");
  const headB = await t.head("b");
  const rowB = t.store.repoLandings("A-1")[1];
  expect(rowB?.commit_sha).toBe(headB);
  expect(rowB?.base_commit).toBe(headB);
  // The commits of the repos changed: the card keeps its landing commit and gets a second
  // card.landed, which names the new repo commits.
  expect(t.store.landingCommit(CARD)).toBe(first.a);
  expect(t.landedEvents()).toBe(2);
  expect(t.pushes).toHaveLength(2);
  const past = hqPastLanding(t.realGit, () => {
    throw new Error("no worker in this test");
  });
  const branch = await t.repo.gitIn(t.dirs.b, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const at = { repo: t.dirs.b, branch, machine: "hq", cwd: t.dirs.b };
  expect(await past({ ...at, landing: headB })).toBe(false);
  expect(await past({ ...at, landing: first.b })).toBe(true);
});

test.concurrent("after both landed, repo a moves with no commit and repo b has none: the new first commit is a new landing", async () => {
  const t = await setup();
  await t.passed();
  const keyB = await t.part("b");
  expect((await t.ship()).kind).toBe("merged");
  const firstA = await t.head("a");
  t.clock.advance(60_000);
  await t.repo.moveMain();
  await t.repo.gitIn(t.dirs.a, ["fetch", "-q", "origin"]);
  await t.repo.gitIn(t.dirs.a, ["reset", "-q", "--hard", "refs/remotes/origin/main"]);
  await t.verified("a");
  storeReview(t.store, "A-1", unionKey([await t.part("a"), keyB]), "PASS");
  const res = await t.ship();
  expect(res.text).toBe("");
  expect(res.kind).toBe("merged");
  const headA = await t.head("a");
  const rowA = t.store.repoLandings("A-1")[0];
  expect(rowA?.commit_sha).toBe(headA);
  expect(rowA?.base_commit).toBe(headA);
  // The first repo's commit is the card's landing commit: a new one is a new landing.
  expect(firstA).not.toBe(headA);
  expect(t.store.landingCommit(CARD)).toBe(headA);
  expect(t.landedEvents()).toBe(2);
});

/** Moves the main of repo `key` with a teammate's commit and resets the repo onto it. */
async function follow(t: Awaited<ReturnType<typeof setup>>, key: "a" | "b") {
  if (key === "a") await t.repo.moveMain();
  else await t.moveMainOfB();
  await t.repo.gitIn(t.dirs[key], ["fetch", "-q", "origin"]);
  await t.repo.gitIn(t.dirs[key], ["reset", "-q", "--hard", "refs/remotes/origin/main"]);
}

test.concurrent("after both landed, both repos move with no commit: refused empty", async () => {
  const t = await setup();
  await t.passed();
  expect((await t.ship()).kind).toBe("merged");
  const first = t.store.repoLandings("A-1");
  t.clock.advance(60_000);
  await follow(t, "a");
  await follow(t, "b");
  await t.passed();
  const res = await t.ship();
  expect(res).toMatchObject({ kind: "refused", code: "empty" });
  expect(res.text).toContain("no repo of the card has a commit");
  expect(t.store.repoLandings("A-1")).toEqual(first);
  expect(t.landedEvents()).toBe(1);
  expect(t.pushes).toHaveLength(2);
});

test.concurrent("repairs land in both repos, then repo a moves with no commit: the new first commit is a new landing", async () => {
  const t = await setup();
  await t.passed();
  expect((await t.ship()).kind).toBe("merged");
  t.clock.advance(60_000);
  await t.repo.commit(
    { "src/greet.ts": "export const greet = 3;\n" },
    "Fix the greeting",
    t.dirs.a,
  );
  await t.repo.commit({ "src/part.ts": "export const part = 4;\n" }, "Fix the part", t.dirs.b);
  await t.passed();
  // Repo b keeps the base it lands from in the card's key.
  const keyB = await t.part("b");
  expect((await t.ship()).kind).toBe("merged");
  const repairA = await t.head("a");
  expect(t.store.landingCommit(CARD)).toBe(repairA);
  expect(t.landedEvents()).toBe(2);
  t.clock.advance(60_000);
  await follow(t, "a");
  await t.verified("a");
  storeReview(t.store, "A-1", unionKey([await t.part("a"), keyB]), "PASS");
  const res = await t.ship();
  expect(res.text).toBe("");
  expect(res.kind).toBe("merged");
  expect(t.store.repoLandings("A-1")[0]?.commit_sha).toBe(await t.head("a"));
  expect(t.store.landingCommit(CARD)).toBe(await t.head("a"));
  expect(t.landedEvents()).toBe(3);
});

const LANDED_B = { sha: "9".repeat(40), base: "8".repeat(40) };

/** Repo b has a landing row at the tree `tree` (its worktree's, by default); merged unless `open`. */
async function landedB(t: Awaited<ReturnType<typeof setup>>, open = false, tree?: string) {
  t.store.recordRepoLanding({
    card_id: "A-1",
    repo_key: "b",
    repo: "b",
    commit_sha: LANDED_B.sha,
    base_commit: LANDED_B.base,
    head_tree: tree ?? (await t.part("b")).tree,
    changed_files: 1,
    merged_at: open ? null : 1_000,
  });
}

/** The PASS review of the card, at the key that ship asks for now. */
async function reviewedNow(t: Awaited<ReturnType<typeof setup>>) {
  const all = await cardKeyOf(t.store, "A-1", {
    clock: t.clock,
    logger: new MemoryLogger(t.clock),
  });
  if (!all.ok || all.value === null) throw new Error("no card key");
  storeReview(t.store, "A-1", { base: all.value.baseCommit, tree: all.value.headTree }, "PASS");
  return all.value;
}

test.concurrent("repo b landed and was re-made at its landing: no result of b is owed, repo a lands", async () => {
  const t = await setup(["a"]);
  await landedB(t);
  await t.verified("a");
  const key = await reviewedNow(t);
  // Repo b is at its landed tree, under the landing's base, not under its own merge base.
  const partB = key.parts.find((p) => p.key === "b");
  expect(partB).toMatchObject({ landed: true, baseCommit: LANDED_B.base });
  expect(partB?.baseCommit).not.toBe((await t.part("b")).base);
  const res = await t.ship();
  expect(res.text).toBe("");
  expect(res.kind).toBe("merged");
  expect(await t.main("a")).toBe(await t.head("a"));
});

test.concurrent("repo b has a landing row at its tree that is not merged: its results are still owed", async () => {
  const t = await setup(["a"]);
  await landedB(t, true);
  await t.verified("a");
  await reviewedNow(t);
  const res = await t.ship();
  expect(res).toMatchObject({ kind: "refused", code: "no-verify-pass" });
  expect(res.text).toContain("repo b");
  expect(t.pushes).toEqual([]);
});

test.concurrent("repo b landed, then took a newer commit: its results are owed again", async () => {
  const t = await setup(["a", "b"]);
  await landedB(t, false, "7".repeat(40));
  await t.verified("a");
  await reviewedNow(t);
  const res = await t.ship();
  expect(res).toMatchObject({ kind: "refused", code: "no-verify-pass" });
  expect(res.text).toContain("repo b");
  expect(t.pushes).toEqual([]);
});

test.concurrent("a review owes no verify result of a landed repo, and owes one of a repo that has not landed", async () => {
  const landed = await setup(["a"]);
  await landedB(landed);
  await landed.verified("a");
  expect((await landed.review()).kind).toBe("verdict");
  const open = await setup(["a"]);
  await landedB(open, true);
  await open.verified("a");
  const refused = await open.review();
  expect(refused).toMatchObject({
    kind: "refused",
    refusal: { kind: "no-verify-pass", repoKey: "b" },
  });
});
