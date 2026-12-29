/** The closed set of typed stop conditions, the older forms that are gone, and what a stop keeps. */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { parseStopCondition, STOP_FORMS } from "../../../src/core/wait-until.ts";
import { openWaitStops, type WaitStop } from "../../../src/tick/open-wait.ts";
import { readLocal } from "../../../src/tick/wait-condition.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const VER = "00000000-0000-4000-8000-0000000000f2";

describe("the grammar", () => {
  test("the kinds parse to a kind and a ref", () => {
    expect(parseStopCondition("command:verify")).toEqual({ kind: "command", ref: "verify" });
    expect(parseStopCondition("dependency:A-1")).toEqual({ kind: "dependency", ref: "A-1" });
    expect(parseStopCondition("deploy:p@0123456")).toEqual({ kind: "deploy", ref: "p@0123456" });
    expect(parseStopCondition("reply:12")).toEqual({ kind: "reply", ref: "12" });
    expect(parseStopCondition("need:3")).toEqual({ kind: "need", ref: "3" });
    expect(parseStopCondition("rehearsal:A-1")).toEqual({ kind: "rehearsal", ref: "A-1" });
    expect(STOP_FORMS).toHaveLength(7);
  });

  test("the older text conditions and malformed refs are refused", () => {
    for (const text of [
      "machine-synced",
      "load-ok",
      "card-landed:A-1",
      "card-done:A-1",
      "verify-ended:A-1",
      "command:",
      "command:Verify now",
      "dependency:a1",
      "deploy:p@xyz",
      "reply:0",
      "reply:abc",
      "need:",
      "",
    ])
      expect(parseStopCondition(text)).toBeNull();
  });
});

function store() {
  const clock = new FakeClock(T0);
  const opened = Store.open(join(tempDir("devd-stop-cond-"), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  return { store: opened.value, clock };
}

test("a verifier that exits during a typed wait keeps the typed condition", () => {
  const { store: s, clock } = store();
  s.insertSession({
    session_id: VER,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: VER,
    cwd: "/w",
    status: "running",
    started_at: 1,
    verifier: true,
  });
  s.setWait(VER, "the deploy", 30, "deploy:p@0123456");
  s.recordSessionExit(VER, null);
  const stop = openWaitStops({ store: s }).get(VER);
  expect(stop).toMatchObject({
    condition: { kind: "deploy", ref: "p@0123456" },
    until: T0 + 30 * MIN,
    exited: true,
  });
  clock.advance(MIN);
});

describe("readLocal", () => {
  const stop = (extra: Partial<WaitStop> = {}): WaitStop => ({
    id: 1,
    at: T0,
    session: "s",
    card: "A-1",
    project: "p",
    until: null,
    reason: "r",
    rule: "waiting",
    condition: { kind: "command", ref: "verify" },
    started: T0,
    hand: false,
    exited: true,
    ...extra,
  });

  test("a stop with no typed condition is unreadable until its deadline", () => {
    const { store: s } = store();
    const legacy = stop({ condition: null, until: T0 + 10 * MIN });
    expect(readLocal(s, T0 + MIN, legacy)).toMatchObject({ state: "unreadable" });
    expect(readLocal(s, T0 + 11 * MIN, legacy)).toMatchObject({
      state: "satisfied",
      source: "deadline",
    });
  });

  test("a dependency or a deploy needs a call out: no local answer", () => {
    const { store: s } = store();
    expect(readLocal(s, T0, stop({ condition: { kind: "dependency", ref: "B-2" } }))).toBeNull();
    expect(readLocal(s, T0, stop({ condition: { kind: "deploy", ref: "p@0123456" } }))).toBeNull();
  });

  test("a command that failed also ends the wait", () => {
    const { store: s, clock } = store();
    clock.advance(MIN);
    s.appendEvent("command.failed", {
      session: "s",
      card: "A-1",
      command: "verify",
      key: "k",
      exit: 1,
      line: "x",
    });
    expect(readLocal(s, clock.now(), stop())).toMatchObject({
      state: "satisfied",
      source: "command",
    });
  });
});

describe("a command stop that nothing can end", () => {
  const stop = (until: number | null = null): WaitStop => ({
    id: 1,
    at: T0,
    session: "s",
    card: "A-1",
    project: "p",
    until,
    reason: "r",
    rule: "waiting",
    condition: { kind: "command", ref: "verify" },
    started: T0,
    hand: false,
    exited: true,
  });

  test("no end event and no run in flight reads as unreadable", () => {
    const { store: s } = store();
    expect(readLocal(s, T0 + MIN, stop())).toEqual({
      state: "unreadable",
      why: "no verify run is in flight for A-1 and none ended",
    });
  });

  test("an open verify reads as unsatisfied, a command.ok as satisfied", () => {
    const { store: s } = store();
    s.appendEvent("verify.admitted", { card: "A-1", pid: process.pid });
    expect(readLocal(s, T0 + MIN, stop())).toEqual({ state: "unsatisfied" });
    const { store: t } = store();
    t.appendEvent("command.ok", { card: "A-1", command: "verify", key: "A-1|verify" });
    expect(readLocal(t, T0 + MIN, stop())).toMatchObject({ state: "satisfied", source: "command" });
  });

  test("the deadline comes first", () => {
    const { store: s } = store();
    expect(readLocal(s, T0 + 2 * MIN, stop(T0 + MIN))).toMatchObject({
      state: "satisfied",
      source: "deadline",
    });
  });
});
