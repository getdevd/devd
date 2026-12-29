/** A live idle Engineer of a landed card, resumed for a repair, still gets its messages typed. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverSessionsLocked } from "../../../src/sessions/lifecycle.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const NOW = 100 * HOUR;
const ID = "00000000-0000-4000-8000-0000000000e1";

/** Card A-1 landed an hour ago and is In Review; its Engineer runs on HQ and asked tl:p. */
function setup(status: "running" | "gone") {
  const clock = new FakeClock(NOW - HOUR);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-1"),
    title: "t",
    state_id: "r",
    state_name: "In Review",
    url: "",
    refreshed_at: NOW - HOUR,
  });
  store.recordLanding(CardId.parse("A-1"), "a".repeat(40));
  clock.advance(HOUR);
  store.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status,
    started_at: NOW - 2 * HOUR,
  });
  if (status === "running") store.setIdleSince(ID, NOW - 1000);
  const ask = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: ID,
    to: "tl:p",
    text: "which order?",
  });
  const reply = store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "tl:p",
    to: ID,
    text: "ship it",
    reply_to: ask,
  });
  const runner = new StubRunner();
  runner.activity = async () => ok({ quiet_s: 600, tool_running: false });
  const typed: string[] = [];
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    waitsDir: tempDir(),
    ensure: async () => ok(undefined),
    typeInto: async (_row, text, onSubmitted) => {
      typed.push(text);
      onSubmitted?.();
      return null;
    },
  };
  const pass = () => recoverSessionsLocked(deps, {}, null, () => true, new Set(), false);
  return { store, runner, typed, reply, pass };
}

test("a live idle Engineer of a landed card gets a pointer to the reply", async () => {
  const t = setup("running");
  await t.pass();
  expect(t.typed).toHaveLength(1);
  expect(t.typed[0]).toContain(String(t.reply));
  expect(t.store.eventsOfKind("message.pointer-pushed").map((e) => e.data.message)).toEqual([
    t.reply,
  ]);
  expect(t.runner.stops).toHaveLength(0);
  expect(t.runner.resumes).toHaveLength(0);
});

test("a gone Engineer of a landed card is not typed into or resumed", async () => {
  const t = setup("gone");
  await t.pass();
  expect(t.typed).toEqual([]);
  expect(t.runner.resumes).toHaveLength(0);
  expect(t.store.pendingMessages([ID]).map((m) => m.id)).toEqual([t.reply]);
  expect(t.store.eventsOfKind("session.resume-refused")).toHaveLength(1);
});
