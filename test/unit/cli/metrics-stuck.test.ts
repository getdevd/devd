import { expect, test } from "bun:test";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DAY = 24 * 3_600_000;
const D0 = Date.UTC(2026, 9, 20);
const NOW = D0 + 2 * DAY + 12 * 3_600_000;

function seeded(): string {
  const home = tempDir();
  const clock = new FakeClock(D0 + 3_600_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store did not open");
  const s = opened.value;
  const landed = (card: string) => s.appendEvent("card.landed", { card, connection: "c" });
  const verdict = (card: string, v: string) =>
    s.appendEvent("pmv.verdict", { card, commit: "x", verdict: v });
  landed("A-1");
  verdict("A-1", "FAIL");
  landed("A-2");
  landed("A-3");
  verdict("A-3", "PASS");
  landed("A-4");
  s.appendEvent("pmv.wait", { card: "A-4", commit: "x", kind: "release" });
  landed("A-5");
  verdict("A-5", "PASS");
  s.appendEvent("card.finished", { card: "A-5", connection: "c", commit: "x" });
  landed("A-6");
  s.appendEvent("pmv.wait", { card: "A-6", commit: "x", kind: "release" });
  landed("A-7");
  s.appendEvent("card.done", { card: "A-7" });
  landed("A-8");
  verdict("A-8", "FAIL");
  landed("A-9");
  s.appendEvent("pmv.wait", { card: "A-9", commit: "x", kind: "release" });
  s.appendEvent("card.moved", { card: "A-10", state: "in_review", connection: "c" });
  landed("A-11");
  s.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-11"),
    title: "t",
    state_id: "d",
    state_name: "Done",
    url: "u",
    refreshed_at: D0,
  });
  const engineer = (id: string, card: string) =>
    s.insertSession({
      session_id: id,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/x",
      status: "running",
      started_at: D0,
    });
  engineer("s4", "A-4");
  engineer("s6", "A-6");
  engineer("s9", "A-9");
  engineer("s10", "A-10");
  clock.advance(1000);
  s.appendEvent("session.exit", { session: "s6", card: "A-6", reason: "done" });
  const ask = s.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:p",
    to: "owner",
    text: "which way?",
  });
  s.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "em",
    to: "owner",
    text: "escalated",
    escalated_from: ask,
  });
  s.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tick",
    to: "owner",
    text: "BLOCKED: devd tick: x",
  });
  s.addMessage({
    kind: "session-answer",
    type: "message",
    from: "tl:p",
    to: "owner",
    text: "ok",
    reply_to: ask,
  });
  clock.advance(3_600_000);
  s.appendEvent("session.exit", { session: "s9", card: "A-9", reason: "done" });
  s.appendEvent("card.blocked-checked", { card: "A-10" });
  clock.advance(DAY + 3_600_000);
  landed("A-8");
  s.appendEvent("card.blocked-checked", { card: "A-10" });
  clock.advance(DAY - 3_600_000);
  s.appendEvent("session.resume", { session: "s9" });
  s.appendEvent("card.blocked-checked", { card: "A-10" });
  s.close();
  return home;
}

async function stuck(home: string, extra: string[] = []) {
  let out = "";
  const nope = () => {
    throw new Error("not used");
  };
  const deps: CliDeps = {
    clock: new FakeClock(NOW),
    env: { HOME: home },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: () => null,
    tracker: nope,
    reviewer: nope,
    verifyResults: nope,
    runner: nope,
    git: nope,
    codeHost: nope,
    readStdin: async () => "",
  };
  const code = await main(["metrics", "stuck", "--days", "3", ...extra], deps);
  return { code, out };
}

const EMPTY_TELLS = {
  "blocked-tick": 0,
  "blocked-audit": 0,
  "blocked-other": 0,
  poll: 0,
  devd: 0,
  other: 0,
};

type Cards = Record<"slot" | "fail" | "passed" | "unchecked", string[]>;

function dayOf(day: string, c: Cards, withPings: boolean) {
  return {
    day,
    stuck: {
      total: c.slot.length + c.fail.length + c.passed.length + c.unchecked.length,
      by_shape: {
        "slot-held-merged": c.slot.length,
        "fail-idle": c.fail.length,
        "passed-unfinished": c.passed.length,
        "landed-unchecked": c.unchecked.length,
      },
    },
    cards: {
      "slot-held-merged": c.slot,
      "fail-idle": c.fail,
      "passed-unfinished": c.passed,
      "landed-unchecked": c.unchecked,
    },
    asks: withPings ? 2 : 0,
    escalated: withPings ? 1 : 0,
    tells: { ...EMPTY_TELLS, "blocked-tick": withPings ? 1 : 0 },
  };
}

test("devd metrics stuck prints the exact report for the seeded store", async () => {
  const { code, out } = await stuck(seeded(), ["--json"]);
  expect(code).toBe(0);
  const notes: string[] = JSON.parse(out).notes;
  expect(notes).toHaveLength(3);
  // A-7 holds only card.done; A-8 reruns on day 2; A-9 resumes on day 3; A-10 never landed;
  // A-11 is Done in the tracker, which drops it from today only.
  const expected = {
    days: [
      dayOf(
        "2026-10-20",
        {
          slot: ["A-4"],
          fail: ["A-1", "A-8"],
          passed: ["A-3"],
          unchecked: ["A-2", "A-7", "A-11"],
        },
        true,
      ),
      dayOf(
        "2026-10-21",
        { slot: ["A-4"], fail: ["A-1"], passed: ["A-3"], unchecked: ["A-2", "A-7", "A-8", "A-11"] },
        false,
      ),
      dayOf(
        "2026-10-22",
        { slot: ["A-4", "A-9"], fail: ["A-1"], passed: ["A-3"], unchecked: ["A-2", "A-7", "A-8"] },
        false,
      ),
    ],
    notes,
  };
  expect(out).toBe(`${JSON.stringify(expected, null, 2)}\n`);
});

test("devd metrics stuck prints one line per day and refuses a bad window", async () => {
  const home = seeded();
  const text = await stuck(home);
  expect(text.out).toContain(
    "2026-10-20: stuck 7 (slot-held-merged 1, fail-idle 2, passed-unfinished 1, landed-unchecked 3); asks 2 (escalated 1); tells blocked-tick 1",
  );
  expect((await stuck(home, ["--threshold-hours", "0"])).code).toBe(2);
});
