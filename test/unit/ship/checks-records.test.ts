/**
 * The three records of a ship call on HQ's store: the late-check window, the read of the
 * checks and the merged head. A record that cannot be written stops the step it guards.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { keyOpRefusal } from "../../../src/cli/hq-ops.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { ChecksReadInput } from "../../../src/ship/checks-records.ts";
import { hqLedger, type LandedLedger, localLedger } from "../../../src/ship/ledger.ts";
import { landedPr, landPr, reuseMerged } from "../../../src/ship/ship.ts";
import type { PullRequest } from "../../../src/vcs/code-host.ts";
import { HEAD, MERGE_COMMIT, run, ScriptedHost, world } from "../../helpers/checks-world.ts";
import { HqWorld, SESSION_ENV, workerCall } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MERGED_STATE: PullRequest["state"] = "merged";
const A1 = CardId.parse("A-1");
const MESSAGE = "Add the greeting\n\nThe app greets the user.";
const MERGED = { head: HEAD, merge_commit: MERGE_COMMIT, no_environment: true };
const READ: ChecksReadInput = {
  card: "A-1",
  head: HEAD,
  rule: "all-runs",
  outcome: "merge",
  results: [],
};

test("a local ledger turns a store error into an error result for each record", async () => {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.close();
  const ledger = localLedger(opened.value);
  const window = await ledger.recordChecksWindow({ card: "A-1", head: HEAD, created_at: 1 });
  const read = await ledger.recordChecksRead(READ);
  const merged = await ledger.recordMerged({ card: "A-1", ...MERGED });
  for (const res of [window, read, merged]) expect(res.ok).toBe(false);
});

/** A ledger of the world's store whose named record fails. */
const failing =
  (fail: "recordChecksRead" | "recordChecksWindow") =>
  (store: Store): LandedLedger => ({
    ...localLedger(store),
    [fail]: async () => err("HQ down, retry"),
  });

test("a failed read record refuses with checks-failed and asks for no merge", async () => {
  const w = await world({ ledger: failing("recordChecksRead") });
  w.host.checks = { kind: "read", value: [run("build", 1, "success")] };
  const res = await landPr(w.ctx, w.key, MESSAGE, w.host.pr);
  expect(!res.ok && res.error.code).toBe("checks-failed");
  expect(w.host.merges).toBe(0);
});

test("a failed window record refuses with checks-failed and asks for no merge", async () => {
  const w = await world({ ledger: failing("recordChecksWindow") });
  const res = await landPr(w.ctx, w.key, MESSAGE, w.host.pr);
  expect(!res.ok && res.error.code).toBe("checks-failed");
  expect(w.host.merges).toBe(0);
});

test("the HQ ledger sends each record to its HQ op, and HQ stores them", async () => {
  const hq = new HqWorld(new FakeClock(1_000));
  const ledger = hqLedger(workerCall(hq, { ...SESSION_ENV, DEVD_CARD: A1 }), hq.clock);
  const window = await ledger.recordChecksWindow({ card: "A-1", head: HEAD, created_at: 500 });
  expect(window).toEqual({ ok: true, value: { since: 500, until: 500 + 180_000, now: 1_000 } });
  // A repeat of the call reads the window back and writes nothing.
  await ledger.recordChecksWindow({ card: "A-1", head: HEAD, created_at: 900 });
  expect((await ledger.recordChecksRead(READ)).ok).toBe(true);
  expect((await ledger.recordMerged({ card: "A-1", ...MERGED })).ok).toBe(true);
  const kinds = (s: Store) =>
    s.eventsOfKind("ship.checks-window", "ship.checks-read", "ship.merged").map((e) => e.kind);
  expect(hq.store(kinds)).toEqual(["ship.checks-window", "ship.checks-read", "ship.merged"]);
  const worker = Store.open(join(tempDir(), "worker.db"), new FakeClock(1));
  if (!worker.ok) throw new Error(worker.error.kind);
  expect(kinds(worker.value)).toEqual([]);
  worker.value.close();
  // HQ refuses an input it cannot read, and the ledger returns its text.
  const bad = await ledger.recordMerged({ card: "A-1", ...MERGED, merge_commit: "" });
  expect(!bad.ok && bad.error.length > 0).toBe(true);
});

/** A ledger that counts `finishLanding` and fails `recordMerged` while `broken` is set. */
function counting(broken: { on: boolean }, finished: { n: number }) {
  return (store: Store): LandedLedger => {
    const base = localLedger(store);
    return {
      ...base,
      recordMerged: async (i) => (broken.on ? err("HQ down, retry") : base.recordMerged(i)),
      finishLanding: async (l) => {
        finished.n++;
        return base.finishLanding(l);
      },
    };
  };
}

test("a merge the host reports is recorded before the landing is finished, and is retried", async () => {
  const broken = { on: true };
  const finished = { n: 0 };
  const host = new ScriptedHost(0);
  host.pr = { ...host.pr, state: "merged", mergedAt: 500, mergeCommit: MERGE_COMMIT };
  const w = await world({ host, ledger: counting(broken, finished) });
  w.store.recordLanding(A1, "9".repeat(40));
  w.store.recordMerge({ card_id: A1, repo: "r", merge_time: 4_242, card_class: "1-3" });
  const row = w.store.getCard(A1);
  if (row === null) throw new Error("no card row");
  const first = await reuseMerged(w.ctx, row);
  expect(first !== null && !first.ok && first.error.code).toBe("checks-failed");
  expect(finished.n).toBe(0);
  broken.on = false;
  const second = await reuseMerged(w.ctx, row);
  expect(second?.ok).toBe(true);
  expect(w.events("ship.merged")).toEqual([{ card: "A-1", ...MERGED, pr: 1 }]);
  expect(finished.n).toBe(1);
  expect(w.store.getCard(A1)?.merge_time).toBe(4_242);
});

test("landedPr records head, merge commit and whether the repo has an environment", async () => {
  for (const env of [undefined, { name: "devd", installed: true }]) {
    let stored = -1;
    const host = new ScriptedHost(0);
    const merged = {
      ...host.pr,
      state: MERGED_STATE,
      mergedAt: 500,
      mergeCommit: MERGE_COMMIT,
    };
    const w = await world({
      host,
      config: env === undefined ? {} : { pmv_environment: env },
      ledger: (store) => {
        const base = localLedger(store);
        return {
          ...base,
          finishLanding: async (l) => {
            // The merged head is stored already when the landing is finished.
            stored = store.eventsOfKind("ship.merged").length;
            return base.finishLanding(l);
          },
        };
      },
    });
    const res = await landedPr(w.ctx, merged);
    expect(res.ok).toBe(true);
    expect(stored).toBe(1);
    expect(w.events("ship.merged")).toEqual([
      { card: "A-1", ...MERGED, pr: 1, no_environment: env === undefined },
    ]);
  }
});

test("recording the same merge twice, the second after the landing, leaves one event", async () => {
  const w = await world();
  const input = { card: "A-1", ...MERGED };
  expect((await w.ctx.ledger.recordMerged(input)).ok).toBe(true);
  await w.ctx.ledger.finishLanding({
    card_id: A1,
    commit: MERGE_COMMIT,
    repo: "r",
    merge_time: 500,
    card_class: "1-3",
    connection: "one",
  });
  expect((await w.ctx.ledger.recordMerged(input)).ok).toBe(true);
  expect(w.events("ship.merged")).toHaveLength(1);
});

test("a card-bound HQ key may run the three records for its own card only", () => {
  const inputs: [string, unknown][] = [
    ["recordChecksWindow", { card: "A-1", head: HEAD, created_at: 1 }],
    ["recordChecksRead", READ],
    ["recordMerged", { card: "A-1", ...MERGED }],
  ];
  for (const [op, input] of inputs) {
    expect(keyOpRefusal(op, input, "A-1")).toBeNull();
    expect(keyOpRefusal(op, input, "B-2")).not.toBeNull();
  }
});
