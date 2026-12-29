import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err } from "../../../src/core/result.ts";
import { PENDING_ROW_RUNTIME, Store } from "../../../src/core/store.ts";
import { markGone } from "../../../src/sessions/gone-check.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const BY = "spawn.ts:gone-check";
const ID = "00000000-0000-4000-8000-000000000001";

function setup(runtime: string, handle: string, machine = "hq") {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine,
    runtime,
    handle,
    cwd: "/w/1",
    status: "running",
    started_at: clock.now() - 13_000,
  });
  const row = store.getSession(ID);
  if (row === null) throw new Error("no row");
  const logger = new MemoryLogger(clock);
  const runner = new StubRunner();
  return { clock, store, row, logger, runner };
}

describe("the gone check stops what it marks gone", () => {
  test("a row read as stopped twice is stopped once, then recorded", async () => {
    const s = setup("claude", "devd-session-1");
    s.runner.status_.set(ID, "stopped");
    await markGone(
      [s.row],
      { runner: s.runner, clock: s.clock, logger: s.logger, store: s.store },
      BY,
    );
    expect(s.runner.stops).toEqual([ID]);
    expect(s.store.getSession(ID)?.status).toBe("gone");
    expect(s.store.eventsOfKind("session.exit")).toHaveLength(1);
  });

  test("a failed stop keeps the row live", async () => {
    const s = setup("claude", "devd-session-1");
    s.runner.status_.set(ID, "stopped");
    s.runner.stop = async (ref) => {
      s.runner.stops.push(ref.sessionId);
      return err({ kind: "stop-failed", detail: "unit busy" });
    };
    await markGone(
      [s.row],
      { runner: s.runner, clock: s.clock, logger: s.logger, store: s.store },
      BY,
    );
    expect(s.runner.stops).toEqual([ID]);
    expect(s.store.getSession(ID)?.status).toBe("running");
    expect(s.store.eventsOfKind("session.exit")).toHaveLength(0);
  });

  test("a row reserved before its launch has no unit yet and is not read", async () => {
    // `systemctl is-active` prints "inactive" for a unit that does not exist yet.
    const s = setup(PENDING_ROW_RUNTIME, "pending");
    s.runner.status_.set(ID, "stopped");
    await markGone(
      [s.row],
      { runner: s.runner, clock: s.clock, logger: s.logger, store: s.store },
      BY,
    );
    expect(s.runner.stops).toEqual([]);
    expect(s.store.getSession(ID)?.status).toBe("running");
  });

  test("a reserved row stays unread within the launch grace", async () => {
    const s = setup(PENDING_ROW_RUNTIME, "pending");
    s.runner.status_.set(ID, "stopped");
    s.clock.advance(60_000);
    await markGone(
      [s.row],
      { runner: s.runner, clock: s.clock, logger: s.logger, store: s.store },
      BY,
    );
    expect(s.runner.stops).toEqual([]);
    expect(s.store.getSession(ID)?.status).toBe("running");
  });

  test("a row on another machine with no runner to stop it is not marked gone", async () => {
    const s = setup("claude", "devd-session-1", "w1");
    s.runner.status_.set(ID, "stopped");
    await markGone(
      [s.row],
      { runner: s.runner, clock: s.clock, logger: s.logger, store: s.store },
      BY,
    );
    expect(s.runner.stops).toEqual([]);
    expect(s.store.getSession(ID)?.status).toBe("running");
  });
});
