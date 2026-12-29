/**
 * The first review of the new conversation after a phase handoff. A resume starts the new
 * conversation first and records `resumed_at` and the new conversation id after it, so the
 * review can run while the row still shows the old conversation and the old start time.
 * The timestamps and ids are those of a real run.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { holdAtBoundary } from "../../../src/cli/handoff.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { homeWith } from "../../helpers/hq-world.ts";

const SESSION = "a879be9d-2b43-4c83-9706-6e8431319cd8";
const A = SESSION;
const B = "46f30f9c-9f99-4a7f-9047-a27a02e27790";
const STARTED = 1797002314191;
const HELD = 1797002326421;
const RESUMED = 1797002371583;

function world() {
  const clock = new FakeClock(STARTED);
  const home = homeWith({ engineer: { handoff_context_tokens: 1 } });
  const config = loadConfig(join(home, ".devd", "config.json"));
  if (!config.ok) throw new Error("the config does not load");
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession(
    {
      session_id: SESSION,
      name: "eng:PH-1:1",
      role: "engineer",
      card_id: "PH-1",
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: SESSION,
      cwd: home,
      status: "running",
      started_at: STARTED,
    },
    { at: STARTED },
  );
  store.recordSegmentMessages(SESSION, [
    {
      id: "t1",
      model: "m",
      tool: "claude",
      cli_version: "1",
      at: STARTED + 1_000,
      usage: {
        input_tokens: 0,
        cache_read_tokens: 27_743,
        cache_creation_tokens: 0,
        output_tokens: 0,
      },
    },
  ]);
  const env = { DEVD_SESSION_ID: SESSION };
  const call = () => holdAtBoundary(store, config.value, env, "PH-1");
  const boundaries = () => store.eventsOfKind("engineer.phase-boundary");
  return { clock, store, call, boundaries };
}

describe("the first review of the conversation a phase handoff starts", () => {
  test("writes one boundary of conversation B with held false, before the resume is recorded", () => {
    const w = world();
    w.clock.advance(HELD - STARTED);
    expect(w.call()).not.toBeNull();
    expect(w.boundaries().map((e) => [e.data.conversation, e.data.held])).toEqual([[A, true]]);
    // The tick stops conversation A, names conversation B and starts it.
    w.clock.advance(40_000);
    w.store.recordSessionExit(SESSION, "stop");
    w.store.appendEvent("engineer.conversation-start", {
      session: SESSION,
      to: B,
    });
    // B runs its first review now; `resumed_at` and the conversation id come after it.
    w.clock.advance(1_000);
    expect(w.call()).toBeNull();
    expect(w.boundaries().map((e) => [e.data.conversation, e.data.held])).toEqual([
      [A, true],
      [B, false],
    ]);
    // A second call in B writes nothing, before and after the resume is recorded.
    expect(w.call()).toBeNull();
    w.clock.advance(RESUMED - w.clock.now());
    expect(w.store.markSessionResumed(SESSION)).toBe(true);
    w.store.setConversationId(SESSION, B);
    expect(w.call()).toBeNull();
    expect(w.boundaries()).toHaveLength(2);
  });
  test("a later restart to conversation C writes a boundary of C too", () => {
    const w = world();
    w.clock.advance(HELD - STARTED);
    w.call();
    const C = "5c5c5c5c-5c5c-4c5c-8c5c-5c5c5c5c5c5c";
    for (const to of [B, C]) {
      w.clock.advance(1_000);
      w.store.recordSessionExit(SESSION, "stop");
      w.store.appendEvent("engineer.conversation-start", { session: SESSION, to });
      w.clock.advance(1_000);
      expect(w.call()).toBeNull();
      expect(w.call()).toBeNull();
      expect(w.store.markSessionResumed(SESSION)).toBe(true);
      w.store.setConversationId(SESSION, to);
    }
    expect(w.boundaries().map((e) => [e.data.conversation, e.data.held])).toEqual([
      [A, true],
      [B, false],
      [C, false],
    ]);
  });
});
