import { describe, expect, test } from "bun:test";
import type { Clock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import type { SessionRef } from "../../../src/sessions/runner.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { stopNoProgress } from "../../../src/tick/watchdog.ts";
import { HOUR, SPEND_NOW, spendRig } from "../../helpers/spend-rig.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";

const STOP_MS = 2_000;
const REASON = "no progress for 30 minutes";

/** A runner whose stop takes `ms` of the fake clock. */
class SlowRunner extends StubRunner {
  readonly clock: Clock;
  readonly ms: number;
  constructor(clock: Clock, ms: number) {
    super();
    this.clock = clock;
    this.ms = ms;
  }
  override async stop(s: SessionRef) {
    if (this.ms > 0) await this.clock.sleep(this.ms);
    return super.stop(s);
  }
}

function rig(ms: number) {
  const r = spendRig({
    machines: { hq: { slots: 1 }, w1: { slots: 1, ssh: { host: "w1", user: "u", key: "/k" } } },
  });
  const worker = new SlowRunner(r.clock, ms);
  const calls = new TickCalls(r.clock);
  const insert = (id: string, status: "running" | "gone", startedAgo: number) =>
    r.store.insertSession(
      {
        session_id: id,
        name: "eng:C-1",
        role: "engineer",
        card_id: "C-1",
        project: "p",
        machine: "w1",
        runtime: "fake",
        handle: id,
        cwd: r.home,
        status,
        started_at: SPEND_NOW - startedAgo,
      },
      { at: SPEND_NOW - startedAgo },
    );
  const id = "00000000-0000-4000-8000-0000000000aa";
  insert(id, "running", 10 * HOUR);
  worker.status_.set(id, "running");
  const ctx = () => {
    const base = r.ctx();
    return {
      ...base,
      life: calls.life({ ...base.life, runnerFor: () => worker, machines: base.config.machines }),
    };
  };
  /** One pass of the rule; the fake clock moves on so a slow stop and its detach fall due. */
  async function pass(): Promise<void> {
    let done = false;
    const run = stopNoProgress(ctx(), "p").finally(() => {
      done = true;
    });
    // A rejection is read at the end; until then the clock drives the call.
    run.catch(() => undefined);
    for (let i = 0; i < 100 && !done; i++) {
      r.clock.advance(100);
      for (let j = 0; j < 50; j++) await Promise.resolve();
    }
    await run;
  }
  /** The exit that the session check stores for a stop that answered late. */
  const storeExit = (session = id) =>
    r.store.recordSessionExit(
      session,
      "stop",
      "tick",
      { actor: "tick", reason: REASON },
      { name: "no-progress", why: REASON },
    );
  const parks = () =>
    r.store.eventsOfKind("card.parked").filter((e) => e.data.cause === "no-progress").length;
  const messages = () =>
    r.store.messagesSince(0).filter((m) => m.to_addr === "tl:p" && m.text.includes("parked"))
      .length;
  return { ...r, id, insert, pass, storeExit, parks, messages, worker };
}

describe("a no-progress stop that the worker answers late", () => {
  test("is followed up in the next pass, once", async () => {
    const r = rig(STOP_MS);
    await expect(r.pass()).rejects.toMatchObject({ deferral: true });
    expect(r.parks()).toBe(0);
    expect(r.messages()).toBe(0);
    expect(r.storeExit()).toBe(true);
    await r.pass();
    expect(r.parks()).toBe(1);
    expect(r.messages()).toBe(1);
    await r.pass();
    expect(r.parks()).toBe(1);
    expect(r.messages()).toBe(1);
  });

  test("a stop that answers at once is followed up in the same pass", async () => {
    const r = rig(0);
    await r.pass();
    expect(r.parks()).toBe(1);
    expect(r.messages()).toBe(1);
    await r.pass();
    expect(r.parks()).toBe(1);
    expect(r.messages()).toBe(1);
  });

  const gone = async (setup: (r: ReturnType<typeof rig>) => void) => {
    const r = rig(STOP_MS);
    await expect(r.pass()).rejects.toMatchObject({ deferral: true });
    r.storeExit();
    setup(r);
    await r.pass();
    return r;
  };

  test("a done card gets no park", async () => {
    const r = await gone((x) => x.store.setCardStage("C-1", "todo", "done", "seed"));
    expect(r.parks()).toBe(0);
    expect(r.messages()).toBe(0);
  });

  test("a landed card gets no park", async () => {
    const r = await gone((x) => x.store.recordLanding(CardId.parse("C-1"), "a".repeat(40)));
    expect(r.parks()).toBe(0);
  });

  test("a card with a newer Engineer session gets no park", async () => {
    const r = await gone((x) =>
      x.insert("00000000-0000-4000-8000-0000000000bb", "running", 60_000),
    );
    expect(r.parks()).toBe(0);
  });
});
