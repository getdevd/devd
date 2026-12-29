/** A pane that stands still raises no alarm by itself; the 30-minute stuck rule still acts. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type AuditCtx, runAudit } from "../../../src/tick/audit.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { blockerPass } from "../../../src/tick/blocker-pass.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { loose } from "../../helpers/loose.parser.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const START = 1_800_000_000_000;
const ENG = "00000000-0000-4000-8000-0000000000e1";
const TL = "00000000-0000-4000-8000-0000000000a1";
const EM = "00000000-0000-4000-8000-0000000000b1";
/** A pane with no tool line and no turn end: nothing in it changes. */
const STILL = "line a\nline b\n";

const config = Config.parse({
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "KEY",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p: { repo: "/r/o/p", connection: "c" } },
  // These tests are about the code checks: triage is off.
  tick: { triage: { daily_cap: 0 } },
});

function world() {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  let pane = STILL;
  class PaneRunner extends StubRunner {
    override async pane() {
      return ok(pane);
    }
  }
  const ctx: AuditCtx = {
    store,
    config,
    life: { clock, runner: new PaneRunner(), store, lockDir: tempDir(), rolesDir: tempDir() },
    tally: newTally(),
    failed: false,
    calls: new TickCalls(clock),
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  const session = (id: string, role: "engineer" | "tl" | "em") =>
    store.insertSession({
      session_id: id,
      name: { engineer: "eng:A-1", tl: "tl:p", em: "em" }[role],
      role,
      card_id: role === "engineer" ? "A-1" : null,
      project: role === "em" ? null : "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: clock.now(),
    });
  const pass = async (minutes: number) => {
    clock.advance(minutes * MIN);
    await runAudit({ ...ctx, calls: new TickCalls(clock) });
  };
  const blockerCtx = loose<TickCtx>({
    config,
    env: { KEY: "key" },
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: { errors: 0, errorEvents: 0 },
    seams: {},
  });
  return {
    store,
    session,
    pass,
    setPane: (text: string) => {
      pane = text;
    },
    /** The blockers of one cause, open or closed. */
    blockers: (cause: string) => store.listBlockers({ all: true }).filter((b) => b.cause === cause),
    /** The messages the audit queued, for any address: those that the test did not send. */
    audit: () =>
      store
        .messagesOf(["em", "tl:p", "eng:A-1", ENG, TL, EM])
        .filter((m) => m.text !== "please read"),
    blockerPass: () => blockerPass(blockerCtx),
  };
}

type W = ReturnType<typeof world>;

/** An unread message that has been due for 11 minutes. */
function dueMessage(w: W, to: string) {
  w.store.addMessage({ kind: "session-tell", type: "message", from: "x", to, text: "please read" });
}

describe("a pane that stood still for 11 minutes", () => {
  async function engineerStays(withMessage: boolean) {
    const w = world();
    w.session(ENG, "engineer");
    if (withMessage) dueMessage(w, ENG);
    await w.pass(0);
    await w.pass(11);
    expect(w.blockers("audit-stall")).toEqual([]);
    expect(w.audit()).toEqual([]);
  }

  test("an Engineer with a due unread message gets no stall blocker and no message", () =>
    engineerStays(true));

  test("an Engineer with no message gets no stall blocker and no message", () =>
    engineerStays(false));

  test("an Engineer whose pane ended its turn gets no stall blocker", async () => {
    const w = world();
    w.session(ENG, "engineer");
    dueMessage(w, ENG);
    w.setPane("done for now\n❯ \n");
    await w.pass(0);
    await w.pass(11);
    expect(w.blockers("audit-stall")).toEqual([]);
  });

  test("a TL and the EM raise no stall message", async () => {
    const w = world();
    w.session(TL, "tl");
    w.session(EM, "em");
    dueMessage(w, TL);
    dueMessage(w, EM);
    await w.pass(0);
    await w.pass(11);
    expect(w.audit()).toEqual([]);
    expect(w.blockers("audit-stall")).toEqual([]);
  });

  test("the pane record is still stored", async () => {
    const w = world();
    w.session(ENG, "engineer");
    await w.pass(0);
    const first = w.store.auditStall(ENG);
    expect(first).not.toBeNull();
    await w.pass(11);
    expect(w.store.auditStall(ENG)?.since).toBe(first?.since ?? -1);
  });
});

describe("an open stall blocker from before", () => {
  test("closes at the next full pass", async () => {
    const w = world();
    w.session(ENG, "engineer");
    const key = `stall:${ENG}`;
    w.store.saveAuditSent(key, "old", START);
    const opened = openBlocker(w.store, {
      card: "A-1",
      project: "p",
      cause: "audit-stall",
      detail: "the pane stood still",
      remedy: { kind: "none" },
      check: { kind: "audit-recovered", key },
    }).blocker;
    await w.pass(0);
    expect(w.store.auditSent(key)).toBeNull();
    await w.blockerPass();
    expect(w.store.getBlocker(opened.id)?.state).toBe("closed");
  });
});

describe("the stuck rule", () => {
  test("a pane with no tool line for 31 minutes still opens the stuck blocker", async () => {
    const w = world();
    w.session(ENG, "engineer");
    dueMessage(w, ENG);
    await w.pass(0);
    await w.pass(11);
    expect(w.blockers("session-stuck")).toEqual([]);
    await w.pass(18);
    expect(w.blockers("session-stuck")).toEqual([]);
    await w.pass(2);
    expect(w.blockers("session-stuck")).toHaveLength(1);
    expect(w.blockers("audit-stall")).toEqual([]);
  });
});
