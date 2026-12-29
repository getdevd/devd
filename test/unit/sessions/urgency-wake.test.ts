/** The wake rule: each message has an urgency and the tick decides from it when to wake. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverSessionsLocked } from "../../../src/sessions/lifecycle.ts";
import type { SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = 100 * HOUR;

type Mode = "idle" | "gone";

function rig(mode: Mode, config: Partial<Config> = {}) {
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const typed: string[] = [];
  const resumed: SessionSpec[] = [];
  class Runner extends StubRunner {
    override async resume(ref: SessionRef, spec?: SessionSpec) {
      if (spec !== undefined) resumed.push(spec);
      this.status_.set(ref.sessionId, "running");
      return ok(undefined);
    }
  }
  const runner = new Runner();
  runner.activity = async () => ok({ quiet_s: 100_000, tool_running: false });
  const deps = (cfg: Partial<Config>): LifecycleDeps => ({
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    waitsDir: tempDir(),
    config: cfg,
    ensure: async () => ({ ok: true, value: undefined }),
    typeInto: async (_row, text, onSubmitted) => {
      typed.push(text);
      onSubmitted?.();
      return null;
    },
  });
  store.insertSession({
    session_id: "s-em",
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: NOW - 10 * HOUR,
  });
  runner.status_.set("s-em", "running");
  if (mode === "idle") store.setIdleSince("s-em", NOW - 1000);
  else store.recordSessionExit("s-em", "wall-time");
  const send = (text: string, urgency?: "high" | "med" | "low") =>
    store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "em",
      text,
      ...(urgency ? { urgency } : {}),
    });
  /** One tick pass of the recovery, with a fresh deps object: a restart keeps nothing in memory. */
  const pass = async (cfg: Partial<Config> = config) => {
    await recoverSessionsLocked(deps(cfg));
  };
  return { clock, store, typed, resumed, send, pass };
}

describe("a high message", () => {
  test("wakes the recipient at once: one pointer in the same pass", async () => {
    const t = rig("idle");
    const id = t.send("now", "high");
    await t.pass();
    expect(t.typed).toEqual([`devd: new message ${id} from tl:p; run devd inbox`]);
  });

  test("a message sent with no urgency is high", async () => {
    const t = rig("idle");
    const id = t.send("default");
    expect(t.store.getMessage(id)?.urgency).toBe("high");
    await t.pass();
    expect(t.typed).toHaveLength(1);
  });
});

describe("a med or low message with the default config", () => {
  const LATER: Array<"med" | "low"> = ["med", "low"];
  for (const urgency of LATER) {
    test(`${urgency}: no wake at 29 minutes, one at 30`, async () => {
      const t = rig("idle");
      const id = t.send("later", urgency);
      await t.pass();
      expect(t.typed).toEqual([]);
      t.clock.advance(29 * MIN);
      await t.pass();
      expect(t.typed).toEqual([]);
      t.clock.advance(MIN);
      await t.pass();
      expect(t.typed).toEqual([`devd: new message ${id} from tl:p; run devd inbox`]);
    });
  }

  test("another wake at minute 10 delivers it: no extra wake at 30", async () => {
    const t = rig("idle");
    const low = t.send("waiting", "low");
    t.clock.advance(10 * MIN);
    const high = t.send("urgent", "high");
    await t.pass();
    // One wake, and its pointer names both pending messages.
    expect(t.typed).toEqual([`devd: new messages ${low}, ${high} from tl:p; run devd inbox`]);
    // The session read the inbox and acked both.
    t.store.ackMessages([low, high], ["em"]);
    t.clock.advance(20 * MIN);
    await t.pass();
    expect(t.typed).toHaveLength(1);
  });

  test("a restart of the tick between minute 0 and 30 still wakes at 30", async () => {
    const t = rig("idle");
    t.send("later", "med");
    await t.pass();
    t.clock.advance(15 * MIN);
    // `pass` builds new deps each time: nothing of the first pass is kept in memory.
    await t.pass();
    expect(t.typed).toEqual([]);
    t.clock.advance(15 * MIN);
    await t.pass();
    expect(t.typed).toHaveLength(1);
  });

  test("later_after_min moves the due time", async () => {
    const t = rig("idle", { messages: { later_after_min: 5 } });
    t.send("later", "low");
    t.clock.advance(4 * MIN);
    await t.pass();
    expect(t.typed).toEqual([]);
    t.clock.advance(MIN);
    await t.pass();
    expect(t.typed).toHaveLength(1);
  });

  test("with low: now set, a low message wakes in the same pass", async () => {
    const t = rig("idle", { messages: { wake: { low: "now" } } });
    t.send("low but now", "low");
    await t.pass();
    expect(t.typed).toHaveLength(1);
  });

  test("with high: later set, a high message waits", async () => {
    const t = rig("idle", { messages: { wake: { high: "later" } } });
    t.send("high but later", "high");
    await t.pass();
    expect(t.typed).toEqual([]);
  });
});

describe("the messages of one recipient that are due wake it once together", () => {
  test("one med and two low due at 30 minutes make one wake naming 3 messages", async () => {
    const t = rig("idle");
    const a = t.send("a", "med");
    const b = t.send("b", "low");
    const c = t.send("c", "low");
    t.clock.advance(30 * MIN);
    await t.pass();
    expect(t.typed).toEqual([`devd: new messages ${a}, ${b}, ${c} from tl:p; run devd inbox`]);
  });
});

describe("a wake lists the pending messages and acks them", () => {
  test("a resumed session gets every pending message in its text, and they are acked", async () => {
    const t = rig("gone");
    const high = t.send("HIGHTEXT", "high");
    const low = t.send("LOWTEXT", "low");
    await t.pass();
    expect(t.resumed).toHaveLength(1);
    const text = t.resumed[0]?.firstMessage ?? "";
    expect(text).toContain("HIGHTEXT");
    expect(text).toContain("LOWTEXT");
    expect(text).not.toContain("Run `devd ack");
    expect(t.store.getMessage(high)?.acked_at).not.toBeNull();
    expect(t.store.getMessage(low)?.acked_at).not.toBeNull();
    expect(t.store.pendingMessages(["em", "s-em"])).toEqual([]);
  });
});

describe("a due later message for a recipient with no running session", () => {
  test("starts no session and is not dropped; the next wake lists it", async () => {
    const t = rig("gone");
    const low = t.send("LOWTEXT", "low");
    t.clock.advance(40 * MIN);
    await t.pass();
    expect(t.resumed).toEqual([]);
    expect(t.store.getMessage(low)?.acked_at).toBeNull();
    // A high message starts the session, and its text lists the waiting one too.
    t.send("HIGHTEXT", "high");
    await t.pass();
    expect(t.resumed).toHaveLength(1);
    expect(t.resumed[0]?.firstMessage).toContain("LOWTEXT");
    expect(t.store.getMessage(low)?.acked_at).not.toBeNull();
  });
});
