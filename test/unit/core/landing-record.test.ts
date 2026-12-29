/**
 * Each landing records its sequence, commit, checkout and per-repository commits.
 * The ship cases run `shipCard` over a fake Git and a fake host, as `reopened-card-landing`.
 */

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { LATEST_SCHEMA_VERSION, Store } from "../../../src/core/store.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import type {
  CodeHost,
  CodeHostError,
  PullRequest,
  Unreadable,
} from "../../../src/vcs/code-host.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("A-1");
const X = "1".repeat(40);
const Y = "2".repeat(40);
const R2A = "3".repeat(40);
const R2B = "4".repeat(40);
const TREE = "e".repeat(40);
const MAIN = "9".repeat(40);

function open(path: string, clock = new FakeClock(5_000)): Store {
  const res = Store.open(path, clock);
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}
const fresh = () => open(join(tempDir("landing-record-"), "devd.db"));

const finish = (s: Store, commit: string, repo = "/r/a") =>
  s.finishLanding({
    card_id: CARD,
    commit,
    repo,
    merge_time: 100,
    card_class: "1-3",
    connection: "one",
  });

function repoRow(s: Store, key: string, commit: string) {
  s.recordRepoLanding({
    card_id: CARD,
    repo_key: key,
    repo: `/r/${key}`,
    commit_sha: commit,
    base_commit: MAIN,
    head_tree: TREE,
    changed_files: 1,
    merged_at: 100,
  });
}

const landed = (s: Store) => s.eventsOfKind("card.landed").map((e) => e.data);

test("two repos: a repo-2-only change is a second landing; a repeat adds none", () => {
  const s = fresh();
  repoRow(s, "r1", X);
  repoRow(s, "r2", R2A);
  finish(s, X);
  const at = s.landingTime(CARD);
  finish(s, X);
  expect(landed(s)).toHaveLength(1);
  expect(s.landingTime(CARD)).toBe(at);
  repoRow(s, "r2", R2B);
  finish(s, X);
  const events = landed(s);
  expect(events.map((e) => e.seq)).toEqual([1, 2]);
  expect(events[1]?.repos).toEqual([
    { repo_key: "r1", commit_sha: X },
    { repo_key: "r2", commit_sha: R2B },
  ]);
  for (const e of events) expect(e.commit).toBe(X);
  expect(s.landingCommit(CARD)).toBe(X);
});

test("a repeat after the clock moved keeps the stored landing time", () => {
  const clock = new FakeClock(5_000);
  const s = open(join(tempDir("landing-record-"), "devd.db"), clock);
  finish(s, X);
  const at = s.landingTime(CARD);
  clock.advance(60_000);
  finish(s, X);
  expect(s.landingTime(CARD)).toBe(at);
  finish(s, Y);
  expect(s.landingTime(CARD)).toBe((at ?? 0) + 60_000);
});

test("a change of the first repo adds one event with the new first commit", () => {
  const s = fresh();
  repoRow(s, "r1", X);
  repoRow(s, "r2", R2A);
  finish(s, X);
  repoRow(s, "r1", Y);
  finish(s, Y);
  finish(s, Y);
  const events = landed(s);
  expect(events).toHaveLength(2);
  expect(events[1]?.commit).toBe(Y);
  expect(s.landingCommit(CARD)).toBe(Y);
  expect(s.newestLanding(CARD)?.seq).toBe(2);
});

test("a finish that failed after the repo rows is repeated into exactly one event", () => {
  const s = fresh();
  repoRow(s, "r1", X);
  repoRow(s, "r2", R2A);
  finish(s, X);
  repoRow(s, "r2", R2B);
  // The process stopped here, before `finishLanding`; the retry runs it once.
  finish(s, X);
  finish(s, X);
  expect(landed(s)).toHaveLength(2);
});

test("adoption of X adds one event with seq 1; a finish of the same commit adds none", () => {
  const s = fresh();
  s.adoptLanding({
    card_id: CARD,
    commit: X,
    repo: "/r/a",
    merge_time: 100,
    card_class: "1-3",
    connection: "one",
    project: "p",
  });
  expect(landed(s)).toEqual([
    { card: "A-1", connection: "one", seq: 1, commit: X, repo: "/r/a", project: "p", repos: [] },
  ]);
  finish(s, X);
  expect(landed(s)).toHaveLength(1);
});

test("the same commit in a different checkout or project is a new landing", () => {
  const s = fresh();
  const landing: Parameters<Store["finishLanding"]>[0] = {
    card_id: CARD,
    commit: X,
    repo: "/r/a",
    merge_time: 100,
    card_class: "1-3",
    connection: "one",
  };
  const first = { repo: "/r/a", project: "p" };
  const moved = { repo: "/r/b", project: "p" };
  const shared = { repo: "/r/b", project: "q" };
  for (const source of [first, moved, shared]) {
    expect(s.finishLanding(landing, source)).toBe(true);
    expect(s.finishLanding(landing, source)).toBe(false);
  }
  expect(landed(s).map(({ seq, repo, project }) => ({ seq, repo, project }))).toEqual([
    { seq: 1, ...first },
    { seq: 2, ...moved },
    { seq: 3, ...shared },
  ]);
});

test("upgrade: legacy events get seq, the newest an identity that equals none", () => {
  const dir = tempDir("landing-record-upgrade-");
  const path = join(dir, "devd.db");
  const first = open(path);
  for (let i = 0; i < 3; i++) first.appendEvent("card.landed", { card: "A-1", connection: "one" });
  first.appendEvent("card.landed", { card: "B-1", connection: "one" });
  first.recordLanding(CARD, X);
  first.close();
  const raw = new Database(path);
  raw.run("PRAGMA user_version = 88");
  raw.close();
  const s = open(path);
  expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(89);
  const mine = landed(s).filter((e) => e.card === "A-1");
  expect(mine.map((e) => e.seq)).toEqual([1, 2, 3]);
  expect(mine[2]?.commit).toBeNull();
  expect(mine[0]?.commit).toBeUndefined();
  expect(landed(s).find((e) => e.card === "B-1")?.seq).toBe(1);
  finish(s, X);
  finish(s, X);
  expect(
    landed(s)
      .filter((e) => e.card === "A-1")
      .map((e) => e.seq),
  ).toEqual([1, 2, 3, 4]);
});

// ---- ship: a retry after a crash records the landing once ----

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
  projects: { p1: { repo: "example-handle2/one", connection: "one" } },
};

class FakeGit {
  readonly root: string;
  readonly head: string;
  readonly headInMain: boolean;
  constructor(root: string, head: string, headInMain: boolean) {
    this.root = root;
    this.head = head;
    this.headInMain = headInMain;
  }
  answer(args: readonly string[]): { code: number; out: string } {
    const [cmd = "", ...rest] = args;
    const done = (out = "") => ({ code: 0, out });
    if (cmd === "rev-parse") {
      if (rest.includes("--show-toplevel")) return done(this.root);
      if (rest.includes("--git-common-dir")) return done(join(this.root, ".git"));
      const revs = rest.filter((a) => !a.startsWith("--"));
      return done(revs.map((r) => (r.endsWith("^{tree}") ? TREE : this.head)).join("\n"));
    }
    if (cmd === "merge-base") {
      if (rest.includes("--is-ancestor")) return { code: this.headInMain ? 0 : 1, out: "" };
      return done(MAIN);
    }
    const table: Record<string, string> = {
      "symbolic-ref": "devd/A-1",
      config: "git@example.invalid:one.git",
      diff: "d",
      log: "Add the greeting\n\nThe card adds it.\n",
    };
    return done(table[cmd] ?? "");
  }
}

const UNUSED: CodeHostError = { kind: "request-failed", detail: "the host is not asked" };
const UNREAD: Unreadable = { kind: "unreadable", detail: UNUSED.detail };

/** PR mode: the host's latest PR is merged at `headSha`, as the merge commit `mergeCommit`. */
class MergedHost implements CodeHost {
  readonly #pr: PullRequest;
  constructor(headSha: string, mergeCommit: string) {
    this.#pr = {
      number: 1,
      url: "u",
      state: "merged",
      headSha,
      body: "",
      mergedAt: 500,
      mergeCommit,
      changedFiles: 1,
      createdAt: 0,
    };
  }
  async findPr() {
    return ok<PullRequest | null>(this.#pr);
  }
  async openPr() {
    return err(UNUSED);
  }
  async prState() {
    return UNREAD;
  }
  async checksAt() {
    return UNREAD;
  }
  async branchRules() {
    return UNREAD;
  }
  async branchProtection() {
    return UNREAD;
  }
  async merge() {
    return err(UNUSED);
  }
}
const mergedAs = (head: string, mergeCommit: string): CodeHost => new MergedHost(head, mergeCommit);

function world(mode: "direct" | "pr", head: string, headInMain: boolean) {
  const root = tempDir("landing-record-ship-");
  const home = tempDir("landing-record-home-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({
      lint: ["stub-lint"],
      test: ["stub-test"],
      test_report: ".devd/junit.xml",
      ship_mode: mode,
    }),
  );
  const clock = new FakeClock(1_000);
  const store = open(join(home, "devd.db"), clock);
  const tracker = new FakeTracker([
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done" },
    { id: "s-todo", name: "Todo" },
  ]);
  tracker.put("A-1", "In Review", "Add a greeting", "Say hello.");
  const access = openConnection(
    CONFIG,
    "p1",
    { DEVD_TEST_KEY_ONE: "sentinel-value-one" },
    fakeFactory({ one: tracker }).factory,
  );
  if (!access.ok) throw new Error(access.error.kind);
  const git = new FakeGit(root, head, headInMain);
  return { root, home, git, clock, store, access: access.value };
}

async function ship(w: ReturnType<typeof world>, host: CodeHost) {
  const { shipCard } = await import("../../../src/ship/ship.ts");
  expect(shipCard).toBeDefined();
  const runner = async (req: { readonly args: readonly string[] }) => {
    const res = w.git.answer(req.args);
    return ok({ exitCode: res.code, stdout: res.out, stderr: "" });
  };
  return shipCard(
    { card: LinearId.parse("A-1"), cwd: w.root, repo: "example-handle2/one" },
    {
      store: w.store,
      clock: w.clock,
      logger: new MemoryLogger(w.clock),
      git: runner,
      host: () => host,
      tracker: w.access,
      lockDir: join(w.home, "locks"),
      deadlineMs: 30_000,
      startDeadline: (ms: number) => clockDeadline(new FakeClock(0), ms),
    },
  );
}

/** The card landed X; its newest push of Y set the stored commit before the process stopped. */
function landedX(w: ReturnType<typeof world>) {
  finish(w.store, X, "example-handle2/one");
}

test("direct: a push of Y that succeeded before a crash is recorded once", async () => {
  const w = world("direct", Y, true);
  landedX(w);
  w.store.recordLanding(CARD, Y);
  expect(await ship(w, mergedAs(Y, Y))).toEqual({ kind: "merged" });
  expect(landed(w.store).map((e) => e.commit)).toEqual([X, Y]);
  expect(w.store.landingCommit(CARD)).toBe(Y);
  expect(await ship(w, mergedAs(Y, Y))).toEqual({ kind: "merged" });
  expect(landed(w.store)).toHaveLength(2);
});

test("direct: a push of Y that was rejected is never recorded", async () => {
  const w = world("direct", X, true);
  landedX(w);
  w.store.recordLanding(CARD, Y);
  expect(await ship(w, mergedAs(X, X))).toEqual({ kind: "merged" });
  expect(landed(w.store).map((e) => e.commit)).toEqual([X]);
  expect(w.store.landingCommit(CARD)).toBe(X);
});

test("PR: a second merge as Y that was not recorded is recorded once", async () => {
  const head = "5".repeat(40);
  const w = world("pr", head, false);
  landedX(w);
  expect(await ship(w, mergedAs(head, Y))).toEqual({ kind: "merged" });
  expect(landed(w.store).map((e) => e.commit)).toEqual([X, Y]);
  expect(await ship(w, mergedAs(head, Y))).toEqual({ kind: "merged" });
  expect(landed(w.store)).toHaveLength(2);
});

test("legacy card whose stored commit is a rejected Y: the next ship records the landed X", async () => {
  const w = world("direct", X, true);
  for (let i = 0; i < 2; i++)
    w.store.appendEvent("card.landed", { card: "A-1", connection: "one", seq: i + 1 });
  w.store.recordMerge({ card_id: CARD, repo: "/r/a", merge_time: 100, card_class: "1-3" });
  w.store.recordLanding(CARD, Y);
  w.store.close();
  const raw = new Database(join(w.home, "devd.db"));
  raw.run("PRAGMA user_version = 88");
  raw.close();
  const again = open(join(w.home, "devd.db"), w.clock);
  const w2 = { ...w, store: again };
  expect(await ship(w2, mergedAs(X, X))).toEqual({ kind: "merged" });
  const events = landed(again);
  expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
  expect(events[2]?.commit).toBe(X);
  expect(again.landingCommit(CARD)).toBe(X);
});
