/** A red main that a worker opened at the newest commit is checked once by HQ. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import {
  baseRedPass,
  baseRedReply,
  type CheckRun,
  localIncidents,
  type RepoWorld,
} from "../../../src/tick/base-red.ts";
import { tempDir } from "../../helpers/tmp.ts";

const REPO = "git@example.invalid:o/app.git";
const OLD = "a".repeat(40);
const NEWEST = "b".repeat(40);
const AHEAD = "c".repeat(40);
const HISTORY = [OLD, NEWEST, AHEAD];
const CHECK = "test/t.test.ts";
const CARD = "X-1";

const PASSES: CheckRun = { kind: "done", failed: [] };
const FAILS: CheckRun = { kind: "done", failed: [CHECK] };

/** HQ with one row that a worker opened at `rowAt`; main is at NEWEST. HQ holds no answer of its own. */
function hqWithRow(rowAt: string, answer: CheckRun | CheckRun[], during?: (store: Store) => void) {
  const opened = Store.open(join(tempDir("red-recheck-"), "devd.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.openBaseRedRow(REPO, rowAt, CHECK, "evidence.txt");
  store.appendEvent("verify.held", { card: CARD, repo: REPO, base: rowAt, checks: [CHECK] });
  const runs: string[] = [];
  const regated: string[] = [];
  const world: RepoWorld = {
    store,
    repo: REPO,
    runner: async (commit) => {
      runs.push(commit);
      during?.(store);
      return Array.isArray(answer) ? (answer[runs.length - 1] ?? FAILS) : answer;
    },
    isAncestor: async (a, of) => HISTORY.indexOf(a) <= HISTORY.indexOf(of),
    newest: async () => NEWEST,
    regate: (card) => {
      regated.push(card);
      return true;
    },
  };
  return { store, world, runs, regated, pass: () => baseRedPass(store, [world]) };
}

describe("a row of a red main", () => {
  test("at-newest: a check that passes on HQ releases the row and its cards, with one run", async () => {
    const w = hqWithRow(NEWEST, PASSES);
    await w.pass();
    expect(w.store.baseRed(REPO, CHECK)?.state).toBe("released");
    expect(w.store.baseRed(REPO, CHECK)?.released_by).toBe(NEWEST);
    expect(w.store.eventsOfKind("main.green").map((e) => e.data.cards)).toEqual([[CARD]]);
    expect(w.regated).toEqual([CARD]);
    await w.pass();
    expect(w.runs).toEqual([NEWEST]);
  });

  test("at-newest: a check that fails twice on HQ stays held and is not run again", async () => {
    const w = hqWithRow(NEWEST, FAILS);
    await w.pass();
    await w.pass();
    expect(w.store.baseRed(REPO, CHECK)?.state).toBe("open");
    // The two runs of the first pass confirm the failure; the second pass reads the stored answer.
    expect(w.runs).toEqual([NEWEST, NEWEST]);
    expect(w.store.eventsOfKind("main.green")).toHaveLength(0);
    expect(w.store.eventsOfKind("main.red.moved")).toHaveLength(0);
  });

  test("at-newest: a run that times out stores no answer and leaves the row held", async () => {
    const w = hqWithRow(NEWEST, { kind: "timeout" });
    // Another machine found the check flaky here: that is no answer of HQ.
    await localIncidents(w.store).flaky(REPO, NEWEST, CHECK, "one.txt", "two.txt");
    await w.pass();
    expect(w.store.baseRed(REPO, CHECK)?.state).toBe("open");
    expect(w.store.baseCheck(REPO, NEWEST, CHECK)).toBeNull();
    expect(w.runs).toEqual([NEWEST]);
  });

  test("at-newest: a check that fails once and passes once on HQ is flaky and releases the row", async () => {
    const w = hqWithRow(NEWEST, [FAILS, PASSES]);
    await w.pass();
    await w.pass();
    expect(w.store.baseRed(REPO, CHECK)?.state).toBe("released");
    expect(w.store.eventsOfKind("verify.flaky")).toHaveLength(1);
    expect(w.runs).toEqual([NEWEST, NEWEST]);
  });

  test("at-newest: two rows are checked in runs of their own", async () => {
    const w = hqWithRow(NEWEST, PASSES);
    w.store.openBaseRedRow(REPO, NEWEST, "test/u.test.ts", "evidence.txt");
    await w.pass();
    expect(w.runs).toEqual([NEWEST, NEWEST]);
    expect(w.store.openBaseRed(REPO)).toHaveLength(0);
  });

  test("a file beside a failure in one run gets no stored answer", async () => {
    const w = hqWithRow(NEWEST, FAILS);
    const beside = "test/u.test.ts";
    const reply = await baseRedReply(w.world, {
      base: NEWEST,
      failing: [CHECK, beside],
      evidence: "",
    });
    expect(reply.own).toEqual([beside]);
    expect(w.store.baseCheck(REPO, NEWEST, CHECK)).toBe(true);
    expect(w.store.baseCheck(REPO, NEWEST, beside)).toBeNull();
  });

  test("at-newest: a hold that a worker stores after the release is ended once", async () => {
    const w = hqWithRow(NEWEST, PASSES);
    await w.pass();
    const late = { card: "X-2", repo: REPO, base: NEWEST, checks: [CHECK] };
    w.store.appendEvent("verify.held", late);
    // A hold on another base is not of this release.
    w.store.appendEvent("verify.held", { ...late, card: "X-3", base: AHEAD });
    await w.pass();
    await w.pass();
    const greens = w.store.eventsOfKind("main.green").map((e) => e.data.cards);
    expect(greens).toEqual([[CARD], ["X-2"]]);
    expect(w.store.messagesOf(["eng:X-2"])).toHaveLength(1);
    expect(w.store.messagesOf(["eng:X-3"])).toHaveLength(0);
  });

  test("at-newest: a hold older than a release that does not name its card is ended once", async () => {
    const w = hqWithRow(NEWEST, PASSES);
    const missed = { card: "X-2", repo: REPO, base: NEWEST, checks: [CHECK] };
    w.store.appendEvent("verify.held", missed);
    w.store.releaseBaseRed(REPO, CHECK, NEWEST);
    w.store.appendEvent("main.green", { repo: REPO, commit: NEWEST, check: CHECK, cards: [CARD] });
    await w.pass();
    await w.pass();
    expect(w.store.eventsOfKind("main.green").map((e) => e.data.cards)).toEqual([[CARD], ["X-2"]]);
    expect(w.store.messagesOf(["eng:X-2"])).toHaveLength(1);
  });

  test("at-newest: a card held on two checks is told once, when the last one is released", async () => {
    const other = "test/a.test.ts";
    for (const late of [CHECK, other]) {
      let ready = false;
      const w = hqWithRow(NEWEST, PASSES);
      w.store.openBaseRedRow(REPO, NEWEST, other, "evidence.txt");
      const two = { card: "X-2", repo: REPO, base: NEWEST, checks: [other, CHECK] };
      w.store.appendEvent("verify.held", two);
      const runner = async (_commit: string, ids: readonly string[]): Promise<CheckRun> =>
        ids.includes(late) && !ready ? { kind: "timeout" } : PASSES;
      const pass = () => baseRedPass(w.store, [{ ...w.world, runner }]);
      await pass();
      await pass();
      expect(w.store.openBaseRed(REPO).map((r) => r.check_id)).toEqual([late]);
      expect(w.store.messagesOf(["eng:X-2"])).toHaveLength(0);
      ready = true;
      await pass();
      await pass();
      expect(w.store.messagesOf(["eng:X-2"])).toHaveLength(1);
    }
  });

  test("at-newest: a card that passed its verify before the release is not told", async () => {
    const w = hqWithRow(NEWEST, PASSES);
    w.store.appendEvent("verify.attempt", { card: CARD, outcome: "passed" });
    await w.pass();
    await w.pass();
    expect(w.store.baseRed(REPO, CHECK)?.state).toBe("released");
    expect(w.store.eventsOfKind("main.green")).toHaveLength(1);
    expect(w.store.messagesOf([`eng:${CARD}`])).toHaveLength(0);
  });

  test("at-newest: a main that moves while the check runs is checked at its new commit", async () => {
    let newest = NEWEST;
    const w = hqWithRow(NEWEST, PASSES, () => {
      newest = AHEAD;
    });
    const pass = () => baseRedPass(w.store, [{ ...w.world, newest: async () => newest }]);
    await pass();
    expect(w.store.baseRed(REPO, CHECK)?.state).toBe("open");
    await pass();
    expect(w.runs).toEqual([NEWEST, AHEAD]);
    expect(w.store.baseRed(REPO, CHECK)?.released_by).toBe(AHEAD);
  });

  test("at-newest: a row opened again at another commit while the check runs stays held", async () => {
    const w = hqWithRow(NEWEST, PASSES, (store) => {
      store.releaseBaseRed(REPO, CHECK, NEWEST);
      store.openBaseRedRow(REPO, AHEAD, CHECK, "evidence.txt");
    });
    await w.pass();
    expect(w.runs).toEqual([NEWEST]);
    expect(w.store.baseRed(REPO, CHECK)?.state).toBe("open");
    expect(w.store.baseRed(REPO, CHECK)?.base_commit).toBe(AHEAD);
  });

  test("at-newest: after HQ passes it, a failure that a worker stored there is the card's own", async () => {
    const hq = hqWithRow(NEWEST, PASSES);
    await hq.pass();
    const worker = hqWithRow(NEWEST, FAILS);
    worker.store.putBaseCheck(REPO, NEWEST, CHECK, true);
    const reply = await baseRedReply(
      { ...worker.world, incidents: localIncidents(hq.store) },
      { base: NEWEST, failing: [CHECK], evidence: "" },
    );
    expect(reply.own).toEqual([CHECK]);
    expect(reply.stale).toEqual([]);
    expect(reply.red).toEqual([]);
  });

  test("at an older commit it follows the newest commit as before", async () => {
    const green = hqWithRow(OLD, PASSES);
    await green.pass();
    expect(green.store.baseRed(REPO, CHECK)?.released_by).toBe(NEWEST);
    const red = hqWithRow(OLD, FAILS);
    await red.pass();
    expect(red.store.baseRed(REPO, CHECK)?.base_commit).toBe(NEWEST);
    expect(red.store.eventsOfKind("main.red.moved")).toHaveLength(1);
    const flaky = hqWithRow(OLD, [FAILS, PASSES]);
    await flaky.pass();
    expect(flaky.store.baseRed(REPO, CHECK)?.state).toBe("open");
  });

  test("at a commit newer than the one HQ reads, no check runs", async () => {
    const w = hqWithRow(AHEAD, PASSES);
    await w.pass();
    expect(w.runs).toEqual([]);
    expect(w.store.baseRed(REPO, CHECK)?.state).toBe("open");
  });
});
