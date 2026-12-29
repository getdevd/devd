/**
 * The ship gate for a card of two repositories: a PASS of each verify stage in every repo,
 * each under its repo key, and one PASS review at the key of both repos together.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { cpSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { SHIP_DEADLINE_MS, shipCard } from "../../../src/ship/ship.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { budget } from "../../helpers/budget.ts";
import { joinRepos, type TestPart, unionKey } from "../../helpers/card-key.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ShipRepo, storeReview } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// Each test makes one repo (a few git commands), reads two keys and makes one ship call.
setDefaultTimeout(budget({ git: 12, calls: 1, callMs: SHIP_DEADLINE_MS }));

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

type Stage = "static" | "full";
const BOTH: readonly Stage[] = ["static", "full"];

/** Card A-1 of repos a and b. Repo b is a copy of a: the same base commit and the same tree. */
async function setup() {
  const root = lastingTempDir("devd-ship-repos-", () => {});
  const repo = await ShipRepo.create({}, root);
  repo.config({ ship_mode: "direct" });
  await repo.commit({ "src/greet.ts": "export const greet = 1;\n" }, "Add the greeting");
  const copy = join(root, "repo-b");
  cpSync(repo.dir, copy, { recursive: true });
  const key = await repo.key();
  const parts: TestPart[] = [
    { key: "a", dir: repo.dir, ...key },
    { key: "b", dir: copy, ...(await repo.key(copy)) },
  ];
  const clock = new SupervisedClock(10_000);
  const opened = Store.open(join(repo.home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  joinRepos(store, "A-1", parts);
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
  /** Ships from repo a; a refusal is its code and its text. */
  async function ship(cwd = repo.dir) {
    const outcome = await shipCard(
      { card: LinearId.parse("A-1"), cwd, repo: "example-handle2/one" },
      {
        store,
        clock,
        logger,
        git: gitRunner({ clock, logger, env: repo.env() }),
        host: () => new FakeCodeHost(repo.remote, clock),
        tracker: connection,
        lockDir: join(repo.home, "locks"),
        deadlineMs: SHIP_DEADLINE_MS,
        startDeadline: (ms: number) => clockDeadline(deadline, ms),
      },
    );
    return outcome.kind === "refused"
      ? { kind: outcome.kind, code: outcome.refusal.code, text: JSON.stringify(outcome.refusal) }
      : { kind: outcome.kind, code: "", text: "" };
  }
  /** Stores a PASS of each of `stages` for the ids of the card's repos, under `repoKey`. */
  function verified(repoKey: string, stages: readonly Stage[] = BOTH) {
    const result = VerifyResult.parse({
      card_id: "A-1",
      base_commit: key.base,
      head_commit: key.base,
      tree_id: key.tree,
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
      card_id: CardId.parse("A-1"),
      base_commit: key.base,
      tree_id: key.tree,
      passed: true,
      verified_at: 500,
      result,
    };
    for (const stage of stages) store.putVerification(row, stage, repoKey);
  }
  /** A second checkout of repo a, not a worktree of the card, with a commit of its own. */
  async function stray() {
    const dir = join(root, "stray");
    cpSync(repo.dir, dir, { recursive: true });
    await repo.commit({ "src/extra.ts": "export const extra = 2;\n" }, "Add an extra", dir);
    return dir;
  }
  return { key, parts, store, ship, stray, verified, union: unionKey(parts) };
}

test.concurrent("both stages in both repos and the review of both: ships", async () => {
  const t = await setup();
  expect(t.parts[1]).toMatchObject(t.key);
  t.verified("a");
  t.verified("b");
  storeReview(t.store, "A-1", t.union, "PASS");
  expect((await t.ship()).kind).toBe("merged");
});

test.concurrent("both stages in repo a alone: refused, names repo b", async () => {
  const t = await setup();
  t.verified("a");
  storeReview(t.store, "A-1", t.union, "PASS");
  const res = await t.ship();
  expect(res).toMatchObject({ kind: "refused", code: "no-verify-pass" });
  expect(res.text).toContain("no PASS devd verify result for repo b, base ");
});

test.concurrent("results under the key of a card of one repo are not results of repo a", async () => {
  const t = await setup();
  t.verified("");
  t.verified("b");
  storeReview(t.store, "A-1", t.union, "PASS");
  const res = await t.ship();
  expect(res).toMatchObject({ kind: "refused", code: "no-verify-pass" });
  expect(res.text).toContain("for repo a, base ");
});

test.concurrent("no full stage in repo b: refused, names repo b", async () => {
  const t = await setup();
  t.verified("a");
  t.verified("b", ["static"]);
  storeReview(t.store, "A-1", t.union, "PASS");
  const res = await t.ship();
  expect(res).toMatchObject({ kind: "refused", code: "no-full-pass" });
  expect(res.text).toContain("no PASS devd verify --full result for repo b, base ");
});

test.concurrent("a review of repo a alone is not the review of the card", async () => {
  const t = await setup();
  t.verified("a");
  t.verified("b");
  storeReview(t.store, "A-1", t.key, "PASS");
  const res = await t.ship();
  expect(res).toMatchObject({ kind: "refused", code: "no-review-pass" });
  expect(res.text).toContain(`base ${t.union.base.slice(0, 12)} and tree `);
});

test.concurrent("a repo of the card with no worktree: refused", async () => {
  const t = await setup();
  t.verified("a");
  t.verified("b");
  storeReview(t.store, "A-1", t.union, "PASS");
  t.store.deleteWorktree("A-1", "hq", "b");
  const res = await t.ship();
  expect(res).toMatchObject({ kind: "refused", code: "no-verify-pass" });
  expect(res.text).toContain("A-1 has no worktree for repo b on hq");
});

test.concurrent("a ship from a checkout that is not a worktree of the card: refused", async () => {
  const t = await setup();
  t.verified("a");
  t.verified("b");
  storeReview(t.store, "A-1", t.union, "PASS");
  const res = await t.ship(await t.stray());
  expect(res).toMatchObject({ kind: "refused", code: "no-verify-pass" });
  expect(res.text).toContain("is not at the base and tree of a recorded worktree of A-1");
  // The card's own worktree still ships: the refusal came from where the ship ran.
  expect((await t.ship()).kind).toBe("merged");
});
