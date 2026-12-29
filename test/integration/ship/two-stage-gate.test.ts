/**
 * What `devd ship` needs of the two verify stages and the review: a stage 1 PASS, a stage 2
 * PASS and a PASS review, all on one base commit and one tree.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { SHIP_DEADLINE_MS, type ShipDeps, shipCard } from "../../../src/ship/ship.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { budget } from "../../helpers/budget.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ShipRepo, storeReview, storeVerify } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// Each test makes one repo (a few git commands) and one ship call.
setDefaultTimeout(budget({ git: 8, calls: 1, callMs: SHIP_DEADLINE_MS }));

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

const OTHER = "0".repeat(40);

async function setup() {
  const repo = await ShipRepo.create(
    {},
    lastingTempDir("devd-two-stage-ship-", () => {}),
  );
  repo.config({ ship_mode: "direct" });
  await repo.commit({ "src/greet.ts": "export const greet = 1;\n" }, "Add the greeting");
  const clock = new SupervisedClock(10_000);
  const opened = Store.open(join(repo.home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "In Progress", "Greet the user", "Say hello.");
  const open = openConnection(
    CONFIG,
    "p1",
    { DEVD_TEST_KEY_ONE: "sentinel-value-one" },
    fakeFactory({ one: tracker }).factory,
  );
  if (!open.ok) throw new Error(open.error.kind);
  const logger = new MemoryLogger(clock);
  const deadline = new FakeClock(0);
  const ship = (verification?: ShipDeps["verification"]) =>
    shipCard(
      { card: LinearId.parse("A-1"), cwd: repo.dir, repo: "example-handle2/one" },
      {
        store,
        ...(verification === undefined ? {} : { verification }),
        clock,
        logger,
        git: gitRunner({ clock, logger, env: repo.env() }),
        host: () => new FakeCodeHost(repo.remote, clock),
        tracker: open.value,
        lockDir: join(repo.home, "locks"),
        deadlineMs: SHIP_DEADLINE_MS,
        startDeadline: (ms: number) => clockDeadline(deadline, ms),
      },
    );
  return { repo, store, ship };
}

test.concurrent("a static PASS, a full PASS and a review PASS on one key ship", async () => {
  const t = await setup();
  const key = await t.repo.key();
  storeVerify(t.store, "A-1", key, true);
  storeReview(t.store, "A-1", key, "PASS");
  const outcome = await t.ship();
  expect(outcome.kind).toBe("merged");
});

test.concurrent("a static PASS and a review PASS without a full result refuse with no-full-pass", async () => {
  const t = await setup();
  const key = await t.repo.key();
  storeVerify(t.store, "A-1", key, true, ["static"]);
  storeReview(t.store, "A-1", key, "PASS");
  const outcome = await t.ship();
  expect(outcome.kind).toBe("refused");
  if (outcome.kind === "refused") expect(outcome.refusal.code).toBe("no-full-pass");
});

test.concurrent("ship requires the assigned verification source for both stages and the exact tree", async () => {
  const t = await setup();
  const key = await t.repo.key();
  storeVerify(t.store, "A-1", key, true);
  storeReview(t.store, "A-1", key, "PASS");
  const row = t.store.getVerification(CardId.parse("A-1"), key.base, key.tree, "static");
  if (row === null) throw new Error("fixture has no verification");
  const missing = await t.ship(async (request) => {
    expect(request).toMatchObject({ card: "A-1", base: key.base, tree: key.tree });
    return ok(request.stage === "static" ? row : null);
  });
  expect(missing.kind === "refused" && missing.refusal.code).toBe("no-full-pass");
  const mismatch = await t.ship(async () => ok({ ...row, tree_id: OTHER }));
  expect(mismatch.kind === "refused" && mismatch.refusal.code).toBe("no-verify-pass");
});

test.concurrent("a failed full result refuses with no-full-pass", async () => {
  const t = await setup();
  const key = await t.repo.key();
  storeVerify(t.store, "A-1", key, true, ["static"]);
  storeVerify(t.store, "A-1", key, false, ["full"]);
  storeReview(t.store, "A-1", key, "PASS");
  const outcome = await t.ship();
  if (outcome.kind !== "refused") throw new Error(outcome.kind);
  expect(outcome.refusal.code).toBe("no-full-pass");
});

test.concurrent("a full PASS for another base only is not reused", async () => {
  const t = await setup();
  const key = await t.repo.key();
  storeVerify(t.store, "A-1", key, true, ["static"]);
  storeVerify(t.store, "A-1", { base: OTHER, tree: key.tree }, true, ["full"]);
  storeReview(t.store, "A-1", key, "PASS");
  const outcome = await t.ship();
  if (outcome.kind !== "refused") throw new Error(outcome.kind);
  expect(outcome.refusal.code).toBe("no-full-pass");
});

test.concurrent("a full PASS for another tree only is not reused", async () => {
  const t = await setup();
  const key = await t.repo.key();
  storeVerify(t.store, "A-1", key, true, ["static"]);
  storeVerify(t.store, "A-1", { base: key.base, tree: OTHER }, true, ["full"]);
  storeReview(t.store, "A-1", key, "PASS");
  const outcome = await t.ship();
  if (outcome.kind !== "refused") throw new Error(outcome.kind);
  expect(outcome.refusal.code).toBe("no-full-pass");
});

test.concurrent("a review PASS for another base does not satisfy ship", async () => {
  const t = await setup();
  const key = await t.repo.key();
  storeVerify(t.store, "A-1", key, true);
  storeReview(t.store, "A-1", { base: OTHER, tree: key.tree }, "PASS");
  const outcome = await t.ship();
  if (outcome.kind !== "refused") throw new Error(outcome.kind);
  expect(outcome.refusal.code).toBe("no-review-pass");
});

test.concurrent("a static PASS for another tree does not satisfy ship", async () => {
  const t = await setup();
  const key = await t.repo.key();
  storeVerify(t.store, "A-1", { base: key.base, tree: OTHER }, true);
  storeReview(t.store, "A-1", key, "PASS");
  const outcome = await t.ship();
  if (outcome.kind !== "refused") throw new Error(outcome.kind);
  expect(outcome.refusal.code).toBe("no-verify-pass");
});
