/** Each completed audit pass appends one `audit.pass` event with counts only. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type AuditCtx, runAudit } from "../../../src/tick/audit.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const ENG = "00000000-0000-4000-8000-0000000000e1";
const TL = "00000000-0000-4000-8000-0000000000a1";

/** Which message writes of a pass fail: none, all, or the ones at these 0-based positions. */
type Fail = "all" | number[];

function world(asks: number) {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  class PaneRunner extends StubRunner {
    override async pane() {
      return ok("idle prompt\n");
    }
  }
  const sessions: [string, "tl" | "engineer"][] = [
    [TL, "tl"],
    [ENG, "engineer"],
  ];
  for (const [id, role] of sessions)
    store.insertSession({
      session_id: id,
      name: role === "tl" ? "tl:p" : "eng:e1",
      role,
      card_id: role === "tl" ? null : "A-1",
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: clock.now(),
    });
  for (let i = 0; i < asks; i++)
    store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: `q ${i}`,
      acked: true,
    });
  clock.advance(10 * MIN);
  const failing: { at: Fail } = { at: [] };
  let writes = 0;
  const guarded = new Proxy(store, {
    get(target, key) {
      if (key === "addDevdMessage")
        return (...args: Parameters<Store["addDevdMessage"]>) => {
          const n = writes++;
          if (failing.at === "all" || failing.at.includes(n)) throw new Error("the send failed");
          return target.addDevdMessage(...args);
        };
      const v = Reflect.get(target, key);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const ctx: AuditCtx = {
    store: guarded,
    config: Config.parse({ tick: { triage: { daily_cap: 0 } } }),
    life: { clock, runner: new PaneRunner(), store, lockDir: tempDir(), rolesDir: tempDir() },
    tally: newTally(),
    failed: false,
    calls: new TickCalls(clock),
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  /** Runs one pass in which the message writes named by `fail` throw. */
  const pass = async (fail: Fail = []) => {
    failing.at = fail;
    writes = 0;
    await runAudit({ ...ctx, calls: new TickCalls(clock) });
  };
  const passes = () => store.eventsOfKind("audit.pass");
  return { store, clock, pass, passes };
}

/** A first failed pass, then 11 minutes on. */
async function ready(w: ReturnType<typeof world>) {
  await w.pass("all");
  w.clock.advance(11 * MIN);
}

describe("audit.pass event", () => {
  test("all sends succeed: counts for one ask", async () => {
    const w = world(1);
    await ready(w);
    const base = w.passes().length;
    await w.pass();
    const events = w.passes();
    expect(events).toHaveLength(base + 1);
    expect(events.at(-1)?.data).toEqual({
      queued: { "ask-unanswered": 1 },
      due: 1,
      started: 1,
      delivered: 1,
      refused: 0,
      checked_at: w.clock.now(),
    });
  });

  test("findings not due show queued kinds with no sends", async () => {
    const w = world(1);
    await ready(w);
    await w.pass();
    w.clock.advance(MIN);
    await w.pass();
    expect(w.passes().at(-1)?.data).toEqual({
      queued: { "ask-unanswered": 1 },
      due: 0,
      started: 0,
      delivered: 0,
      refused: 0,
      checked_at: w.clock.now(),
    });
  });

  test("a pass with no findings appends one event", async () => {
    const w = world(0);
    // The clock moves after the stall check, so checked_at differs from the event time.
    const forget = w.store.forgetAuditSent.bind(w.store);
    w.store.forgetAuditSent = (keys) => {
      const gone = forget(keys);
      w.clock.advance(1);
      return gone;
    };
    const checked = w.clock.now();
    await w.pass();
    expect(w.passes()).toHaveLength(1);
    const first = w.passes()[0];
    expect(first?.data).toEqual({
      queued: {},
      due: 0,
      started: 0,
      delivered: 0,
      refused: 0,
      checked_at: checked,
    });
    expect(first?.at).not.toBe(checked);
  });

  test("a pane read that throws appends no event", async () => {
    const w = world(1);
    w.store.runningSessions = () => {
      throw new Error("read broke");
    };
    await w.pass();
    expect(w.passes()).toHaveLength(0);
  });

  test("a send that throws counts as started only, and the loop goes on", async () => {
    const w = world(3);
    await ready(w);
    await w.pass([0]);
    expect(w.passes().at(-1)?.data).toMatchObject({
      due: 3,
      started: 3,
      delivered: 2,
      refused: 0,
    });
  });
});
