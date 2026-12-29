import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import {
  engineerCardHolds,
  newCardReads,
  recoverSessionsLocked,
} from "../../../src/sessions/lifecycle.ts";
import type { PaneReading, SessionError } from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

class Quiet extends StubRunner {
  override async activity(): Promise<Result<PaneReading, SessionError>> {
    return ok({ quiet_s: 0, tool_running: false });
  }
}

const RECORDS: readonly ("done" | "hold")[] = ["done", "hold"];
const LIVE_OR_GONE: readonly ("running" | "gone")[] = ["running", "gone"];
const NOW = 1_800_000_000_000;
const SID = "00000000-0000-4000-8000-000000000001";
const SHA = "9b376b81".padEnd(40, "0");

function world(stateName: string, status: "gone" | "running" = "running") {
  const dir = tempDir("devd-stale-done-");
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: SID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: SID,
    cwd: dir,
    status,
    started_at: NOW - 10_000,
  });
  const runner = new Quiet();
  runner.status_.set(SID, status === "gone" ? "stopped" : "running");
  if (status === "running") store.setIdleSince(SID, NOW - 600_000);
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-1"),
    title: "t",
    state_id: "s",
    state_name: stateName,
    url: "",
    refreshed_at: NOW,
  });
  store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:p",
    to: "eng:A-1",
    text: "fix it",
  });
  const deps = { store, runner, clock, lockDir: dir, rolesDir: dir };
  const holds = () => {
    const row = store.getSession(SID);
    if (row === null) throw new Error("no session");
    return engineerCardHolds(row, deps, newCardReads(), []);
  };
  const pending = () => store.pendingMessages(["eng:A-1", SID]).length;
  const typed: string[] = [];
  const recover = () =>
    recoverSessionsLocked({
      ...deps,
      rolesDir: join(dir, "roles"),
      waitsDir: join(dir, "waits"),
      typeInto: async (_r: unknown, text: string) => {
        typed.push(text);
        return null;
      },
    });
  return { store, holds, pending, runner, typed, recover };
}

describe("a stale done or hold record", () => {
  test("a reopened card with an old card.done is open and keeps its message", () => {
    const w = world("In Progress");
    w.store.appendEvent("card.done", { card: "A-1", session: "old" });
    expect(w.holds()).toBe(false);
    expect(w.pending()).toBe(1);
  });

  test("a reopened card with an old pmv hold is open and keeps its message", () => {
    const w = world("In Progress");
    expect(w.store.holdPmv({ card_id: "A-1", commit_sha: SHA, dependency: "env" })).toBe(true);
    expect(w.holds()).toBe(false);
    expect(w.pending()).toBe(1);
  });

  test("a Done card with a card.done record is still terminal", () => {
    const w = world("Done");
    w.store.appendEvent("card.done", { card: "A-1", session: "old" });
    expect(w.holds()).toBe(true);
    expect(w.pending()).toBe(0);
  });

  for (const record of RECORDS)
    for (const status of LIVE_OR_GONE)
      test(`recovery wakes a ${status} Engineer of a reopened card with an old ${record} record`, async () => {
        const w = world("In Review", status);
        if (record === "done") w.store.appendEvent("card.done", { card: "A-1", session: "old" });
        else w.store.holdPmv({ card_id: "A-1", commit_sha: SHA, dependency: "env" });
        await w.recover();
        expect(w.pending()).toBe(1);
        if (status === "gone") expect(w.runner.resumes).toEqual([SID]);
        else expect(w.typed).toHaveLength(1);
      });
});
