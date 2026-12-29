import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type {
  SessionError,
  SessionRef,
  SessionStatus,
  StopOutcome,
} from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SID = "00000000-0000-4000-8000-000000000001";
const UNIT = `devd-session-${SID}`;

/** A machine with unit states and session processes that can outlive their unit. */
class Machine extends StubRunner {
  readonly active = new Set<string>();
  readonly survivors = new Map<string, number>();
  readonly calls: string[] = [];
  /** The unit ends by itself just before the stop reaches it. */
  vanishBeforeStop = false;
  sweepError: string | null = null;

  override async status(s: SessionRef): Promise<Result<SessionStatus, SessionError>> {
    this.calls.push("status");
    return ok(this.active.has(s.handle) ? "running" : "stopped");
  }
  override async stop(s: SessionRef): Promise<Result<StopOutcome, SessionError>> {
    this.calls.push("stop");
    this.active.delete(s.handle);
    if (this.vanishBeforeStop) return err({ kind: "stop-failed", detail: "unit not loaded" });
    this.survivors.delete(s.handle);
    return ok("stopped");
  }
  override async sweep(s: SessionRef): Promise<Result<number, SessionError>> {
    this.calls.push("sweep");
    if (this.sweepError !== null) return err({ kind: "sweep-failed", detail: this.sweepError });
    if (this.active.has(s.handle)) return ok(0);
    const n = this.survivors.get(s.handle) ?? 0;
    this.survivors.delete(s.handle);
    return ok(n);
  }
  count(call: string): number {
    return this.calls.filter((c) => c === call).length;
  }
}

async function rig() {
  const mod = await import("../../../src/sessions/done-cleanup.ts").catch(() => null);
  expect(mod?.cleanDoneUnits).toBeDefined();
  if (mod === null) throw new Error("the done cleanup is missing");
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const machine = new Machine();
  store.insertSession({
    session_id: SID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: UNIT,
    cwd: "/w/1",
    status: "running",
    started_at: 5_000,
  });
  store.recordSessionExit(SID, "done");
  const deps = { store, runner: machine, clock, logger: new MemoryLogger(clock), hq: "hq" };
  const events = () => store.eventsOfKind("session.done-unit-stopped");
  return { mod, machine, deps, events };
}

describe("a done session whose process outlives its unit", () => {
  test("an inactive unit with a surviving process: the process is killed, one event, then no call", async () => {
    const { mod, machine, deps, events } = await rig();
    machine.survivors.set(UNIT, 2);
    await mod.cleanDoneUnits(deps);
    expect(machine.count("stop")).toBe(0);
    expect(machine.survivors.get(UNIT)).toBeUndefined();
    expect(events().length).toBe(1);
    expect(events()[0]?.data).toMatchObject({ session: SID, machine: "hq", killed: 2 });
    const before = machine.calls.length;
    await mod.cleanDoneUnits(deps);
    expect(machine.calls.length).toBe(before);
    expect(events().length).toBe(1);
  });

  test("an inactive unit with no process causes no stop, no kill and no event", async () => {
    const { mod, machine, deps, events } = await rig();
    await mod.cleanDoneUnits(deps);
    expect(machine.count("stop")).toBe(0);
    expect(events().length).toBe(0);
  });

  test("a unit that vanishes before the stop, with no process left, is cleaned up with no event", async () => {
    const { mod, machine, deps, events } = await rig();
    machine.active.add(UNIT);
    machine.vanishBeforeStop = true;
    await mod.cleanDoneUnits(deps);
    expect(machine.count("stop")).toBe(1);
    expect(events().length).toBe(0);
  });

  test("a unit that vanishes before the stop, with a surviving process, kills it with one event", async () => {
    const { mod, machine, deps, events } = await rig();
    machine.active.add(UNIT);
    machine.vanishBeforeStop = true;
    machine.survivors.set(UNIT, 1);
    await mod.cleanDoneUnits(deps);
    expect(machine.survivors.get(UNIT)).toBeUndefined();
    expect(events().length).toBe(1);
    const before = machine.calls.length;
    await mod.cleanDoneUnits(deps);
    expect(machine.calls.length).toBe(before);
    expect(events().length).toBe(1);
  });

  test("a sweep that fails leaves one failure event and the next check tries again", async () => {
    const { mod, machine, deps, events } = await rig();
    machine.survivors.set(UNIT, 1);
    machine.sweepError = "no route";
    await mod.cleanDoneUnits(deps);
    expect(deps.store.eventsOfKind("session.done-unit-stop-failed").length).toBe(1);
    machine.sweepError = null;
    await mod.cleanDoneUnits(deps);
    expect(events().length).toBe(1);
  });
});
