/** A configured worker that the idle sweep stopped on purpose gets no stopped-machine notice. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, EscalationLevel } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { escalate } from "../../../src/tick/escalate.ts";
import { type FlagWritten, newTally } from "../../../src/tick/pass.ts";
import { stoppedWorkerFlags } from "../../../src/tick/rules.ts";
import { tempDir } from "../../helpers/tmp.ts";

function setup() {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "s-em",
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: "em",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  const config: Config = {
    connections: {},
    projects: { p: { repo: "/r", connection: "c" } },
    machines: {
      hq: { slots: 4 },
      w1: { slots: 2, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
    },
  };
  const told: string[][] = [];
  const levels: EscalationLevel[] = ["tl", "em", "owner"];
  const ectx = {
    store,
    tell: async (argv: readonly string[], before?: () => void) => {
      before?.();
      told.push([...argv]);
      return { exitCode: 0, stdout: "queued", stderr: "" };
    },
    escalation: { to: levels, afterTicks: 3, noticesPerHour: 1000 },
    life: { clock },
    tally: { notices: 0 },
  };
  /** One tick pass: the rule, then the real escalation. Returns the flags it raised. */
  const tick = async (): Promise<FlagWritten[]> => {
    const flags: FlagWritten[] = [];
    stoppedWorkerFlags({ failed: false, tally: newTally(), store, config }, "p", flags);
    await escalate("p", ectx, flags, () => {});
    store.appendEvent("tick.run", { project: "p", flag_keys: flags.map((f) => f.key) });
    return flags;
  };
  const emNotices = () => told.filter((t) => t[1] === "em");
  /** Records the stopped state `gapMs` after now, as the sweep does after its stop event. */
  const recordStopped = (gapMs = 30_000): number => {
    clock.advance(gapMs);
    store.setMachinePower({
      machine: "w1",
      state: "stopped",
      changed_at: clock.now(),
      idle_polls: 0,
      idle_since: null,
    });
    return clock.now();
  };
  const recordRunning = (): void => {
    clock.advance(60_000);
    store.setMachinePower({
      machine: "w1",
      state: "running",
      changed_at: clock.now(),
      idle_polls: 0,
      idle_since: null,
    });
  };
  const stopEvent = (caller: string): void => {
    store.appendEvent("machine.stop", { machine: "w1", caller });
  };
  return { clock, tick, emNotices, recordStopped, recordRunning, stopEvent };
}

const stoppedKeys = (flags: FlagWritten[]) =>
  flags.filter((f) => f.key.startsWith("machine-stopped:"));

describe("a stopped worker after a sweep stop", () => {
  test("a sweep stop 30 seconds before the record gives 0 flags and 0 em notices", async () => {
    const s = setup();
    s.stopEvent("sweep");
    s.recordStopped();
    expect(stoppedKeys(await s.tick())).toHaveLength(0);
    expect(s.emNotices()).toHaveLength(0);
  });

  test("no stop event gives one em flag with the unchanged text", async () => {
    const s = setup();
    const changedAt = s.recordStopped();
    const flags = stoppedKeys(await s.tick());
    expect(flags).toHaveLength(1);
    expect(flags[0]?.key).toBe(`machine-stopped:w1:${changedAt}`);
    expect(flags[0]?.levels).toEqual(["em"]);
    expect(flags[0]?.text).toContain(
      "w1 has been stopped (power state stopped) with no session on it; it takes no new Engineer until it runs again; since ",
    );
    expect(s.emNotices()).toHaveLength(1);
  });

  test("a stop by another caller gives one em flag", async () => {
    const s = setup();
    s.stopEvent("ops");
    const changedAt = s.recordStopped();
    const flags = stoppedKeys(await s.tick());
    expect(flags.map((f) => f.key)).toEqual([`machine-stopped:w1:${changedAt}`]);
    expect(s.emNotices()).toHaveLength(1);
  });

  test("a sweep stop more than 10 minutes before the record gives a flag", async () => {
    const s = setup();
    s.stopEvent("sweep");
    s.recordStopped(11 * 60_000);
    expect(stoppedKeys(await s.tick())).toHaveLength(1);
  });

  test("a newer stop by another caller inside the window gives a flag", async () => {
    const s = setup();
    s.stopEvent("sweep");
    s.clock.advance(10_000);
    s.stopEvent("ops");
    s.recordStopped(20_000);
    expect(stoppedKeys(await s.tick())).toHaveLength(1);
  });

  test("a second stop with no new sweep record gives 1 notice", async () => {
    const s = setup();
    s.stopEvent("sweep");
    s.recordStopped();
    expect(await s.tick()).toHaveLength(0);
    s.recordRunning();
    s.clock.advance(20 * 60_000);
    s.recordStopped(0);
    expect(stoppedKeys(await s.tick())).toHaveLength(1);
    expect(s.emNotices()).toHaveLength(1);
  });
});
