import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverSessionsLocked } from "../../../src/sessions/lifecycle.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const NOW = 100 * HOUR;
const POINTER = "message.pointer-pushed";

/** An idle live EM, with the recovery fakes of the reconcile-gone tests plus a typing fake. */
function setup() {
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const typed: string[] = [];
  const runner = new StubRunner();
  runner.activity = async () => ok({ quiet_s: 1, tool_running: true });
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    waitsDir: tempDir(),
    typeInto: async (_row, text, onSubmitted) => {
      typed.push(text);
      onSubmitted?.();
      return null;
    },
  };
  store.insertSession({
    session_id: "s-em",
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: NOW - 10 * HOUR,
  });
  store.setIdleSince("s-em", NOW - 1000);
  const ask = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:p",
    to: "em",
    text: "old",
  });
  store.appendEvent(POINTER, { message: ask });
  store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "em",
    to: "tl:p",
    text: "done",
    reply_to: ask,
  });
  const fresh = store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:p",
    to: "em",
    text: "new",
  });
  return { store, deps, clock, typed, ask, fresh };
}

const pass = async (t: ReturnType<typeof setup>) => {
  await recoverSessionsLocked(t.deps, {}, null, () => true, new Set(), true);
};

describe("an answered, unacked ask with a pushed pointer", () => {
  test("does not hold back a newer message, and recovery reaches it once", async () => {
    const t = setup();
    expect(t.store.pointers(["em", "s-em"]).map((x) => x.message)).toEqual([t.ask]);
    t.clock.advance(301_000);
    await pass(t);
    await pass(t);
    expect(t.typed).toHaveLength(1);
    expect(t.typed[0]).toContain(String(t.fresh));
    expect(t.store.eventsOfKind(POINTER).map((e) => e.data.message)).toEqual([t.ask, t.fresh]);
  });

  test("an unanswered message with a pushed pointer still counts", () => {
    const t = setup();
    const open = t.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "open",
    });
    t.store.appendEvent(POINTER, { message: open });
    expect(t.store.pointers(["em", "s-em"]).map((x) => x.message)).toEqual([t.ask, open]);
  });
});

describe("an answered ask with a pushed pointer and no newer message", () => {
  test("gets no second pointer", async () => {
    const t = setup();
    t.store.ackMessages([t.fresh], ["em"]);
    await pass(t);
    await pass(t);
    expect(t.typed).toEqual([]);
  });
});
