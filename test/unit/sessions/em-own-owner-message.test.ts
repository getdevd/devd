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
const EM = "s-em";

/** An idle live EM that reads the owner address from an earlier message on. */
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
    session_id: EM,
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
  store.setIdleSince(EM, NOW - 1000);
  const start = store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:devd",
    to: "owner",
    text: "first",
  });
  store.appendEvent("owner.push-start", { via: "em", message: start });
  store.ackMessages([start], ["owner"]);
  return { store, deps, clock, typed };
}

const pass = async (t: ReturnType<typeof setup>) => {
  await recoverSessionsLocked(t.deps, {}, null, () => true, new Set(), true);
};

describe("the EM's own message to owner", () => {
  test("is not in its pending list; another sender's is", () => {
    const t = setup();
    t.store.addMessage({ kind: "session-ask", type: "ask", from: EM, to: "owner", text: "q" });
    const tl = t.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:devd",
      to: "owner",
      text: "t",
    });
    expect(t.store.pendingMessages(["em", EM]).map((m) => m.id)).toEqual([tl]);
  });

  test("gets a pointer from the backstop, so the EM shows it in the owner's chat", async () => {
    const t = setup();
    const id = t.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: EM,
      to: "owner",
      text: "q",
    });
    t.clock.advance(301_000);
    await pass(t);
    expect(t.typed).toHaveLength(1);
    expect(t.typed[0]).toContain(String(id));
    expect(t.store.eventsOfKind(POINTER)).toHaveLength(1);
  });

  test("a TL's owner message still gets one pointer", async () => {
    const t = setup();
    const tl = t.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:devd",
      to: "owner",
      text: "t",
    });
    t.clock.advance(301_000);
    await pass(t);
    expect(t.typed).toHaveLength(1);
    expect(t.typed[0]).toContain(String(tl));
  });
});
