import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { startOwnerPushLoop } from "../../../src/poll/owner-push.ts";
import { sendOnly } from "../../helpers/send-only-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;

/** A fake clock that lets the test wait until the loop has armed its next timer. */
class SignalClock extends FakeClock {
  armed = 0;
  override timer(ms: number, fn: () => void): () => void {
    this.armed++;
    return super.timer(ms, fn);
  }
  async reached(n: number): Promise<void> {
    for (let turns = 0; this.armed < n; turns++) {
      if (turns >= 5000) throw new Error(`timer ${n} was never armed`);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}

test("the owner push loop reminds of an open blocker and not of a cleared one", async () => {
  const dir = tempDir();
  const clock = new SignalClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  mkdirSync(join(dir, "locks"));
  const session = (id: string, role: "em" | "engineer", card: string | null) =>
    store.insertSession({
      session_id: id,
      name: id,
      role,
      card_id: card,
      project: null,
      machine: "local",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: START,
    });
  session("em1", "em", null);
  session("e1", "engineer", "A-1");
  session("e2", "engineer", "B-2");
  store.recordSessionExit("e1", "blocked");
  const sent: string[] = [];
  const loop = startOwnerPushLoop({
    store,
    clock,
    config: { owner_push: { transport_url: "http://owner.test", blocker_reminder_minutes: 5 } },
    env: {},
    transport: sendOnly(async ({ text }) => {
      sent.push(text);
      return ok(sent.length);
    }),
    lockDir: join(dir, "locks"),
    warn: () => {},
  });
  try {
    await clock.reached(1);
    for (const card of ["A-1", "B-2"])
      store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "em1",
        to: "owner",
        text: `BLOCKED: ${card} key`,
      });
    clock.advance(5000);
    await clock.reached(2);
    expect(sent.slice(0, 2)).toEqual(["BLOCKED: A-1 key", "BLOCKED: B-2 key"]);
    clock.advance(5 * 60_000);
    await clock.reached(3);
    expect(sent.filter((t) => t.startsWith("still blocked"))).toEqual([
      "still blocked, 5m: BLOCKED: A-1 key",
    ]);
  } finally {
    await loop.end();
  }
});
