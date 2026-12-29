/** A session whose own background command never ends is nudged after 10 minutes idle, never stopped. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { PaneReading, SessionError } from "../../../src/sessions/runner.ts";
import { nudgeIdleEngineer, stopIdleEngineer } from "../../../src/tick/finish.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T0 = 1_800_000_000_000;
const ID = "00000000-0000-4000-8000-000000000001";
const MIN = 60_000;
const YES: true = true;

class Rig extends StubRunner {
  reading: boolean | null = true;
  unreadable = false;
  override async activity(): Promise<Result<PaneReading, SessionError>> {
    if (this.unreadable) return { ok: false, error: { kind: "stop-failed", detail: "x" } };
    return ok({ quiet_s: 9999, tool_running: this.reading });
  }
  override async pane(): Promise<Result<string, SessionError>> {
    return ok("last line\n");
  }
}

type Opts = { verifier?: boolean; idleMinutes?: number; wait?: boolean };

function setup(o: Opts = {}) {
  const dir = tempDir("devd-hung-cmd-");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new Rig();
  store.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: ID,
    cwd: dir,
    status: "running",
    started_at: 1_000,
    ...(o.verifier === true ? { verifier: YES } : {}),
  });
  runner.status_.set(ID, "running");
  if (o.wait === true) store.setWait(ID, "a build", 60);
  store.setIdleSince(ID, T0);
  const config: Config = {
    connections: {},
    projects: {},
    watchdog: o.idleMinutes === undefined ? {} : { idle_minutes: o.idleMinutes },
  };
  const life = { store, runner, clock, lockDir: join(dir, "locks"), rolesDir: join(dir, "roles") };
  const ctx = { store, life, config, tally: newTally(), failed: false };
  const nudges = () =>
    store.pendingMessages(["eng:A-1", ID]).filter((m) => m.message_kind === "session-nudge");
  const after = async (min: number) => {
    clock.advance(min * MIN);
    await nudgeIdleEngineer(ctx, "p1");
  };
  return { store, runner, clock, ctx, nudges, after, life };
}

const modes: [string, Opts][] = [
  ["an Engineer under the default idle limit", {}],
  ["an Engineer with the idle limit off", { idleMinutes: 0 }],
  ["a verifier", { verifier: true }],
];

describe("a running background command", () => {
  for (const [name, o] of modes) {
    test(`${name}: no nudge at 9 minutes, one at 10, no stop`, async () => {
      const t = setup(o);
      await t.after(9);
      expect(t.nudges()).toHaveLength(0);
      await t.after(1);
      const sent = t.nudges();
      expect(sent).toHaveLength(1);
      expect(sent[0]?.text).toContain("background command of this session has not ended");
      await t.after(1);
      expect(t.nudges()).toHaveLength(1);
      expect(t.store.getSession(ID)?.status).toBe("running");
    });

    test(`${name}: it is not stopped after two nudges, far past the idle limits`, async () => {
      const t = setup(o);
      await t.after(10);
      t.store.ackMessages(
        t.nudges().map((m) => m.id),
        ["eng:A-1", ID],
      );
      t.store.setIdleSince(ID, t.clock.now());
      await t.after(10);
      expect(t.store.getSession(ID)?.nudges_in_attempt).toBe(2);
      t.clock.advance(5 * 3_600_000);
      await stopIdleEngineer(t.ctx, "p1");
      const early = await import("../../../src/tick/early-stop.ts");
      // biome-ignore lint/plugin: the watchdog reads only the fields of this partial pass context.
      await early.stopIdleNoWork(t.ctx as unknown as TickCtx, "p1");
      expect(t.store.getSession(ID)?.status).toBe("running");
      expect(t.runner.stops).toEqual([]);
    });
  }

  test("a session in a declared wait gets no nudge", async () => {
    const t = setup({ wait: true });
    await t.after(30);
    expect(t.nudges()).toHaveLength(0);
  });

  test("an unreadable or unknown activity gets no nudge", async () => {
    const a = setup();
    a.runner.unreadable = true;
    await a.after(30);
    expect(a.nudges()).toHaveLength(0);
    const b = setup();
    b.runner.reading = null;
    await b.after(30);
    expect(b.nudges()).toHaveLength(0);
  });
});

describe("no running command", () => {
  test("a session with idle limit off gets today's nudge at 5 minutes", async () => {
    const t = setup({ idleMinutes: 0 });
    t.runner.reading = false;
    await t.after(5);
    const sent = t.nudges();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).not.toContain("background command of this session");
    expect(sent[0]?.text).toContain("devd waiting");
  });

  test("a verifier gets today's nudge at 5 minutes", async () => {
    const t = setup({ verifier: true });
    t.runner.reading = false;
    await t.after(5);
    expect(t.nudges()).toHaveLength(1);
  });

  test("an ordinary Engineer is left to the watchdog", async () => {
    const t = setup();
    t.runner.reading = false;
    await t.after(30);
    expect(t.nudges()).toHaveLength(0);
  });
});
