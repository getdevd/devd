import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { stopSession, stopSessionLocked } from "../../../src/sessions/lifecycle.ts";
import type {
  SessionError,
  SessionRef,
  SessionStatus,
  StopOutcome,
} from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-000000000001";
const FAIL: SessionError = { kind: "stop-failed", detail: "boom" };

class FlakyRunner extends StubRunner {
  statusFails = false;
  stopFails = false;
  /** A failing stop that first ends the session, as a stop does that dies on its way back. */
  stopEndsFirst = false;
  calls = 0;
  override async status(s: SessionRef): Promise<Result<SessionStatus, SessionError>> {
    if (this.statusFails) return err(FAIL);
    return super.status(s);
  }
  override async stop(s: SessionRef): Promise<Result<StopOutcome, SessionError>> {
    this.calls++;
    if (this.stopFails) {
      if (this.stopEndsFirst) this.status_.set(s.sessionId, "stopped");
      return err(FAIL);
    }
    return super.stop(s);
  }
}

function setup() {
  const dir = tempDir("devd-idle-stop-");
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new FlakyRunner();
  const cwd = join(dir, "wt");
  mkdirSync(cwd, { recursive: true });
  const deps = { store, runner, clock, lockDir: join(dir, "locks"), rolesDir: join(dir, "roles") };
  store.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: ID,
    cwd,
    status: "running",
    started_at: 1_000,
  });
  runner.status_.set(ID, "running");
  store.setIdleSince(ID, 5);
  const mark = () => store.markStopping(ID, () => true);
  const step = async () => {
    const mod = await import("../../../src/sessions/idle-stop.ts").catch(() => null);
    expect(mod?.idleStopStep).toBeDefined();
    return (await mod?.idleStopStep(ID, deps)) ?? "missing";
  };
  const row = () => store.getSession(ID);
  const asks = () => store.listEvents().filter((e) => e.kind === "session.idle-stop-ask");
  const failed = () => store.listEvents().filter((e) => e.kind === "session.stop_failed");
  const acts = () => store.eventsOfKind("tick.act").map((e) => e.data.key);
  const allMessages = () => store.messagesOf(["tl:p1"]).map((m) => m.text);
  const messages = () => allMessages().filter((m) => m.includes("idle after 2 nudges"));
  return { store, runner, deps, mark, step, row, asks, failed, acts, messages, allMessages };
}

const prompt = (t: ReturnType<typeof setup>) => t.store.acceptPrompt(ID);

describe("a failed idle stop", () => {
  test("a status failure clears the marker and the next prompt is accepted", async () => {
    const t = setup();
    t.mark();
    t.runner.statusFails = true;
    expect(await t.step()).toBe("cleared");
    expect(t.row()?.stopping_since).toBeNull();
    expect(prompt(t)).toBe(true);
    expect(t.failed()).toHaveLength(1);
    expect(t.acts().some((k) => String(k).startsWith("stop:"))).toBe(false);
  });

  test("a stop failure keeps the marker; the next call sees stopped and records idle", async () => {
    const t = setup();
    t.mark();
    t.runner.stopFails = true;
    t.runner.stopEndsFirst = true;
    expect(await t.step()).toBe("retry");
    expect(t.runner.status_.get(ID)).toBe("stopped");
    expect(prompt(t)).toBe(false);
    expect(t.row()?.stopping_since).not.toBeNull();
    expect(await t.step()).toBe("exited");
    expect(t.row()).toMatchObject({ status: "gone", exit_reason: "idle" });
    expect(t.asks()).toHaveLength(1);
  });

  test("a stop failure then running keeps the marker and asks for stop again", async () => {
    const t = setup();
    t.mark();
    t.runner.stopFails = true;
    expect(await t.step()).toBe("retry");
    expect(await t.step()).toBe("retry");
    expect(prompt(t)).toBe(false);
    t.runner.stopFails = false;
    t.runner.status_.set(ID, "stopped");
    expect(await t.step()).toBe("exited");
    expect(t.row()?.exit_reason).toBe("idle");
    expect(t.asks()).toHaveLength(1);
    expect(t.failed()).toHaveLength(2);
  });

  test("a failed stop then an unreadable status keeps the marker and asks for stop again", async () => {
    const t = setup();
    t.mark();
    t.runner.stopFails = true;
    await t.step();
    expect(t.runner.calls).toBe(1);
    t.runner.statusFails = true;
    expect(await t.step()).toBe("retry");
    expect(t.runner.calls).toBe(2);
    expect(t.row()?.stopping_since).not.toBeNull();
    expect(prompt(t)).toBe(false);
    expect(t.failed().map((e) => e.data.stage)).toEqual(["stop", "status"]);
  });

  test("an unreadable status after a failed stop ends the idle stop when the stop now works", async () => {
    const t = setup();
    t.mark();
    t.runner.stopFails = true;
    await t.step();
    t.runner.stopFails = false;
    t.runner.statusFails = true;
    expect(await t.step()).toBe("exited");
    expect(t.row()?.exit_reason).toBe("idle");
  });

  test("a status error clears the marker only when no stop was called", async () => {
    // Stage history of status only: the marker is cleared.
    const a = setup();
    a.mark();
    a.runner.statusFails = true;
    await a.step();
    expect(a.row()?.stopping_since).toBeNull();
    expect(prompt(a)).toBe(true);
    expect(a.runner.calls).toBe(0);
    // A second status error on status-only history leaves it cleared and prompts accepted.
    a.mark();
    await a.step();
    expect(a.row()?.stopping_since).toBeNull();
    expect(prompt(a)).toBe(true);
    expect(a.runner.calls).toBe(0);
    expect(a.failed().map((e) => e.data.stage)).toEqual(["status", "status"]);
    // Marker set after a stop call: the same status error keeps it.
    const b = setup();
    b.mark();
    b.runner.stopFails = true;
    await b.step();
    b.store.clearStopping(ID);
    b.mark();
    b.runner.statusFails = true;
    await b.step();
    expect(b.row()?.stopping_since).not.toBeNull();
    expect(prompt(b)).toBe(false);
    // Marker set before the stop call and cleared by an earlier status error: a stop failure sets it.
    const c = setup();
    c.mark();
    c.runner.statusFails = true;
    await c.step();
    expect(c.row()?.stopping_since).toBeNull();
    c.mark();
    c.runner.statusFails = false;
    c.runner.stopFails = true;
    await c.step();
    expect(c.row()?.stopping_since).not.toBeNull();
    c.runner.statusFails = true;
    await c.step();
    expect(c.row()?.stopping_since).not.toBeNull();
    expect(prompt(c)).toBe(false);
    expect(c.failed().map((e) => e.data.stage)).toEqual(["status", "stop", "status"]);
  });
});

describe("the third failure", () => {
  test("three stop failures send one ask with the marker text; a fourth call changes nothing", async () => {
    const t = setup();
    t.mark();
    t.runner.stopFails = true;
    expect(await t.step()).toBe("retry");
    expect(await t.step()).toBe("retry");
    expect(await t.step()).toBe("gave-up");
    expect(t.acts()).toContain(`stopfail:${ID}`);
    expect(t.messages()).toEqual([
      "eng:A-1 is idle after 2 nudges and a stop failed: the session did not stop: boom. Prompts to it are refused until you run devd stop or resume it.",
    ]);
    const calls = t.runner.calls;
    expect(calls).toBe(3);
    expect(await t.step()).toBe("nothing");
    expect(t.runner.calls).toBe(calls);
    expect(t.row()?.stopping_since).not.toBeNull();
    expect(t.messages()).toHaveLength(1);
    expect(t.failed()).toHaveLength(3);
  });

  test("three status failures leave prompts accepted and ask with the clear text", async () => {
    const t = setup();
    t.runner.statusFails = true;
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      t.mark();
      seen.push(await t.step());
    }
    expect(seen).toEqual(["cleared", "cleared", "gave-up"]);
    expect(t.messages()).toHaveLength(1);
    expect(t.messages()[0]).toContain("could not be stopped");
    expect(t.messages()[0]).toContain("It still takes prompts");
    expect(await t.step()).toBe("nothing");
    expect(t.runner.calls).toBe(0);
    expect(t.messages()).toHaveLength(1);
    expect(prompt(t)).toBe(true);
    expect(t.row()?.stopping_since).toBeNull();
  });

  test("one status failure then two stop failures give the marker text once", async () => {
    const t = setup();
    t.mark();
    t.runner.statusFails = true;
    await t.step();
    t.mark();
    t.runner.statusFails = false;
    t.runner.stopFails = true;
    expect(await t.step()).toBe("retry");
    expect(await t.step()).toBe("gave-up");
    expect(t.messages()).toHaveLength(1);
    expect(t.messages()[0]).toContain("Prompts to it are refused");
    expect(t.runner.calls).toBe(2);
    expect(await t.step()).toBe("nothing");
    expect(t.runner.calls).toBe(2);
    expect(t.messages()).toHaveLength(1);
    expect(t.acts().filter((k) => k === `stopfail:${ID}`)).toHaveLength(1);
  });
});

describe("a successful idle stop", () => {
  test("is not repeated by a second call", async () => {
    const t = setup();
    t.mark();
    t.runner.status_.set(ID, "stopped");
    expect(await t.step()).toBe("exited");
    const events = t.store.listEvents().length;
    expect(await t.step()).toBe("nothing");
    expect(t.store.listEvents().length).toBe(events);
    expect(t.runner.calls).toBe(0);
    expect(t.asks()).toHaveLength(1);
  });
});

describe("the exit reason", () => {
  const exitNote = (t: ReturnType<typeof setup>) =>
    t.allMessages().find((m) => m.includes("ended"));

  test("an idle stop notifies the TL with reason idle", async () => {
    const t = setup();
    t.mark();
    await t.step();
    expect(exitNote(t)).toBe("A-1 ended (stopped idle after 2 nudges)");
    expect(exitNote(t)).not.toContain("process gone");
    expect(t.store.eventsOfKind("session.exit").map((e) => e.data.reason)).toEqual(["idle"]);
  });

  test("an omitted reason records stop", async () => {
    const t = setup();
    expect((await stopSessionLocked(ID, t.deps)).ok).toBe(true);
    expect(t.row()?.exit_reason).toBe("stop");
    expect(exitNote(t)).toBe("A-1 ended (stopped)");
  });

  test("devd stop records stop", async () => {
    const t = setup();
    expect((await stopSession(ID, t.deps)).ok).toBe(true);
    expect(t.row()?.exit_reason).toBe("stop");
    expect(t.store.eventsOfKind("session.exit").map((e) => e.data.reason)).toEqual(["stop"]);
  });
});
