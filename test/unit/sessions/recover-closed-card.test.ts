/** The recovery pass leaves an Engineer alone when its card is Canceled, Done or held. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { recoverSessionsLocked } from "../../../src/sessions/lifecycle.ts";
import type {
  PaneReading,
  SessionError,
  SessionRef,
  SessionSpec,
} from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

class Quiet extends StubRunner {
  quiet = 0;
  /** Readings used before `quiet`, one per activity call. */
  readonly queue: number[] = [];
  readonly firstMessages: string[] = [];
  override async resume(ref: SessionRef, spec?: SessionSpec) {
    this.firstMessages.push(spec?.firstMessage ?? "");
    return super.resume(ref);
  }
  override async activity(): Promise<Result<PaneReading, SessionError>> {
    return ok({ quiet_s: this.queue.shift() ?? this.quiet, tool_running: false });
  }
}

const ID = "00000000-0000-4000-8000-000000000001";
const T0 = 1_000_000_000;
const SHA = "a".repeat(40);

type State = "canceled" | "done" | "held" | "progress" | "cached-done";
const GONE_OR_RUNNING: readonly ("gone" | "running")[] = ["gone", "running"];
const HELD_EXITS: readonly ("stop" | "blocked")[] = ["stop", "blocked"];
const CLOSED_GONE: readonly State[] = ["canceled", "held"];
const CLOSED_LIVE: readonly State[] = ["canceled", "done", "held"];

function setup(
  state: State,
  status: "gone" | "running",
  cache: "fresh" | "old" | "missing" = "fresh",
  idle = true,
) {
  const dir = tempDir("devd-recover-closed-");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new Quiet();
  store.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: ID,
    cwd: dir,
    status,
    started_at: 1_000,
  });
  runner.status_.set(ID, status === "gone" ? "stopped" : "running");
  if (status === "running" && idle) store.setIdleSince(ID, T0 - 600_000);
  if (cache !== "missing")
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("A-1"),
      title: "t",
      state_id: "s",
      // A done or held card is Done in the tracker; an old record under an open state is a reopened card.
      state_name:
        state === "canceled"
          ? "Canceled"
          : state === "cached-done" || state === "done" || state === "held"
            ? "Done"
            : "In Progress",
      url: "u",
      refreshed_at: cache === "old" ? T0 - 24 * 3_600_000 : T0,
    });
  if (state === "done") store.appendEvent("card.done", { card: "A-1", session: ID, by: "test" });
  if (state === "held") store.holdPmv({ card_id: "A-1", commit_sha: SHA, dependency: "B-2" });
  const msg = store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:p1",
    to: "eng:A-1",
    text: "finish the parser rework, ref 7731",
  });
  const typed: string[] = [];
  const life = {
    store,
    runner,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
    waitsDir: join(dir, "waits"),
    typeInto: async (_r: unknown, text: string) => {
      typed.push(text);
      return null;
    },
  };
  const pending = () => store.pendingMessages(["eng:A-1", ID]).length;
  return { life, runner, store, typed, pending, msg };
}

describe("a gone Engineer session", () => {
  for (const state of CLOSED_GONE)
    test(`is not resumed when its card is ${state}, and its messages are acked`, async () => {
      const t = setup(state, "gone");
      expect(t.pending()).toBe(1);
      await recoverSessionsLocked(t.life);
      expect(t.runner.resumes).toEqual([]);
      expect(t.pending()).toBe(0);
    });

  test("is still looked at when its card is In Progress and not held", async () => {
    const t = setup("progress", "gone");
    await recoverSessionsLocked(t.life);
    expect(t.runner.resumes).toEqual([ID]);
  });
});

describe("a running idle Engineer session", () => {
  for (const state of CLOSED_LIVE)
    test(`gets no notice when its card is ${state}, and its messages are acked`, async () => {
      const t = setup(state, "running");
      await recoverSessionsLocked(t.life);
      expect(t.typed).toEqual([]);
      expect(t.runner.resumes).toEqual([]);
      expect(t.pending()).toBe(0);
    });

  test("still gets its notice when its card is In Progress and not held", async () => {
    const t = setup("progress", "running");
    await recoverSessionsLocked(t.life);
    expect(t.typed).toHaveLength(1);
    expect(t.pending()).toBe(1);
  });
});

describe("a cached or missing card row", () => {
  for (const status of GONE_OR_RUNNING)
    test(`an old Canceled row still stops a ${status} session`, async () => {
      const t = setup("canceled", status, "old");
      await recoverSessionsLocked(t.life);
      expect(t.runner.resumes).toEqual([]);
      expect(t.typed).toEqual([]);
      expect(t.pending()).toBe(0);
    });

  for (const status of GONE_OR_RUNNING)
    test(`a card with no stage row reads as todo: the ${status} session gets its message`, async () => {
      const t = setup("progress", status, "missing");
      const warnings = await recoverSessionsLocked(t.life);
      expect(warnings.some((w) => w.includes("card state unknown"))).toBe(false);
      if (status === "gone") {
        expect(t.runner.resumes).toEqual([ID]);
        expect(t.runner.firstMessages.join("\n")).toContain("finish the parser rework, ref 7731");
      } else expect(t.typed.join("\n")).toContain(String(t.msg));
      expect(t.pending()).toBe(1);
    });
});

describe("a cached Done row", () => {
  for (const status of GONE_OR_RUNNING)
    test(`holds a ${status} session that has no card.done event`, async () => {
      const t = setup("cached-done", status);
      await recoverSessionsLocked(t.life);
      expect(t.runner.resumes).toEqual([]);
      expect(t.typed).toEqual([]);
      expect(t.pending()).toBe(0);
    });
});

describe("a running Engineer that is not idle", () => {
  test("keeps its messages while it works, even when its card is Canceled", async () => {
    const t = setup("canceled", "running", "fresh", false);
    await recoverSessionsLocked(t.life);
    expect(t.runner.resumes).toEqual([]);
    expect(t.pending()).toBe(1);
  });

  test("is not resumed when a second pane reading would call it stalled", async () => {
    const t = setup("canceled", "running", "fresh", false);
    t.runner.queue.push(0);
    t.runner.quiet = 5_000;
    t.life.clock.advance(5_000_000);
    await recoverSessionsLocked(t.life);
    expect(t.runner.resumes).toEqual([]);
  });

  test("has its messages acked when it is stalled on a Canceled card, so no wake resumes it", async () => {
    const t = setup("canceled", "running", "fresh", false);
    t.runner.quiet = 5_000;
    t.life.clock.advance(5_000_000);
    await recoverSessionsLocked(t.life);
    expect(t.runner.resumes).toEqual([]);
    expect(t.pending()).toBe(0);
  });
});

describe("a running idle Engineer with an outstanding pointer", () => {
  test("keeps its messages when its card is Canceled, until it reads them", async () => {
    const t = setup("canceled", "running");
    t.store.appendEvent("message.pointer-pushed", { message: t.msg });
    await recoverSessionsLocked(t.life);
    expect(t.pending()).toBe(1);
  });
});

describe("a gone Engineer at a held exit", () => {
  for (const exit of HELD_EXITS)
    for (const state of CLOSED_GONE)
      test(`keeps its messages after ${exit} on a ${state} card, since recovery would not resume it`, async () => {
        const t = setup(state, "running", "fresh", false);
        t.store.recordSessionExit(ID, exit);
        expect(t.store.getSession(ID)).toMatchObject({ status: "gone", exit_reason: exit });
        await recoverSessionsLocked(t.life);
        expect(t.runner.resumes).toEqual([]);
        expect(t.pending()).toBe(1);
      });
});

describe("an Engineer whose TL was stopped", () => {
  test("keeps its messages on a Canceled card", async () => {
    const t = setup("canceled", "gone");
    t.store.insertSession({
      session_id: "tl-1",
      name: "tl:p1",
      role: "tl",
      card_id: null,
      project: "p1",
      machine: "hq",
      runtime: "fake",
      handle: "tl-1",
      cwd: tempDir(),
      status: "running",
      started_at: 2_000,
    });
    t.store.recordSessionExit("tl-1", "stop");
    await recoverSessionsLocked(t.life);
    expect(t.runner.resumes).toEqual([]);
    expect(t.pending()).toBe(1);
  });
});
