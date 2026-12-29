import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../../src/core/config.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { shipCard } from "../../../src/ship/ship.ts";
import { finishLanded } from "../../../src/tick/done.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { budget } from "../../helpers/budget.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { realClock } from "../../helpers/race.ts";
import { ShipRepo, storeReview, storeVerify } from "../../helpers/ship-repo.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// The ship call ends within SHIP_DEADLINE_MS on the real clock; its git children are killed at
// their own timeouts. The test runs 4 git children of its own: worktree, one commit and the keys.
const SHIP_DEADLINE_MS = 10_000;
setDefaultTimeout(budget({ git: 4 }));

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

test("a ship leaves the card and blocked Engineer open until post-merge verification", async () => {
  const sid = "00000000-0000-4000-8000-000000000001";
  const r = await ShipRepo.create(
    {},
    lastingTempDir("devd-ship-closes-blocked-", () => {}),
  );
  r.config({ ship_mode: "direct" });
  await r.commit({ "src/greet.ts": "export const greet = 1;\n" }, "Add the greeting");
  const clock = realClock;
  const opened = Store.open(join(r.home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const tracker = new FakeTracker([
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done" },
    { id: "s-todo", name: "Todo" },
  ]);
  tracker.put("A-1", "In Progress", "Greet the user", "Say hello.");
  const open = openConnection(
    CONFIG,
    "p1",
    { DEVD_TEST_KEY_ONE: "sentinel-value-one" },
    fakeFactory({ one: tracker }).factory,
  );
  if (!open.ok) throw new Error(open.error.kind);
  store.insertSession({
    session_id: sid,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: sid,
    cwd: r.dir,
    status: "running",
    started_at: 1_000,
  });
  store.appendEvent("card.blocked", { card: "A-1", session: sid, reason: "waiting" });
  store.recordSessionExit(sid, null);
  expect(store.getSession(sid)?.exit_reason).toBe("blocked");
  const key = await r.key(r.dir);
  storeVerify(store, "A-1", key, true);
  storeReview(store, "A-1", key, "PASS");
  const logger = new MemoryLogger(clock);
  const outcome = await shipCard(
    { card: LinearId.parse("A-1"), cwd: r.dir, repo: "example-handle2/one" },
    {
      store,
      clock,
      logger,
      git: gitRunner({ clock, logger, env: r.env() }),
      host: () => new FakeCodeHost(r.remote, clock),
      tracker: open.value,
      lockDir: join(r.home, "locks"),
      deadlineMs: SHIP_DEADLINE_MS,
      startDeadline: (ms: number) => clockDeadline(clock, ms),
    },
  );
  expect(outcome.kind).toBe("merged");
  expect(tracker.cards.get("A-1")?.state.name).toBe("In Review");
  expect(store.getSession(sid)).toMatchObject({ status: "gone", exit_reason: "blocked" });
  const commit = store.landingCommit(CardId.parse("A-1"));
  expect(commit).not.toBeNull();
  if (commit === null) throw new Error("missing landing commit");
  const keyFile = join(r.home, "linear.key");
  writeFileSync(keyFile, "sentinel-value-one\n");
  const ctx = {
    config: { ...CONFIG, linear: { key_file: keyFile } },
    env: { HOME: r.home },
    tracker: fakeFactory({ one: tracker }).factory,
    store,
    failed: false,
    tally: newTally(),
  };
  await finishLanded(ctx, clock, "p1");
  expect(tracker.cards.get("A-1")?.state.name).toBe("In Review");
  store.recordPmvVerdict(
    {
      card_id: CardId.parse("A-1"),
      commit_sha: commit,
      verdict: "FAIL",
      criteria: JSON.stringify([{ n: 1, verdict: "FAIL", evidence: "missing deployment" }]),
    },
    { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
  );
  await finishLanded(ctx, clock, "p1");
  expect(tracker.cards.get("A-1")?.state.name).toBe("In Review");
  store.recordPmvVerdict(
    {
      card_id: CardId.parse("A-1"),
      commit_sha: commit,
      verdict: "PASS",
      criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "observed" }]),
    },
    { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
  );
  await finishLanded(ctx, clock, "p1");
  expect(tracker.cards.get("A-1")?.state.name).toBe("Done");
  expect(store.getSession(sid)).toMatchObject({ status: "gone", exit_reason: "done" });
});
