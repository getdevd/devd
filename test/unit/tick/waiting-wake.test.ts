import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { wakeWaitingEngineers } from "../../../src/tick/waiting-wake.ts";
import { writeMarker } from "../../../src/verify/marker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("A-1");
const T0 = 1_800_000_000_000;
const RULE = "─".repeat(40);
const nothing = { exitCode: 0, stdout: "", stderr: "" };
const unexpected = async (): Promise<never> => {
  throw new Error("unexpected call");
};

const DONE = `⏺ The change is committed. Next: devd verify.\n\n${RULE}\n❯ \n${RULE}\n  ? for shortcuts`;
const OTHER = `⏺ Committed the review fix. Next: devd verify.\n\n${RULE}\n❯ \n${RULE}\n  ? for shortcuts`;
const PLAIN = `⏺ The work is complete and nothing else is left.\n\n${RULE}\n❯ \n${RULE}\n  ? for shortcuts`;
const LONG = "x".repeat(2500);
const long = (tail: string) =>
  `⏺ Committed. Next: devd verify. ${LONG} ${tail}\n\n${RULE}\n❯ \n${RULE}\n  ? for shortcuts`;
const BUSY = `⏺ Reading files\n\n✻ Working… (12s)\n${RULE}\n❯ \n${RULE}\n  esc to interrupt`;

const TOOL_TEXT =
  "A-1: the Engineer's turn ended 5 min ago and a background command of its own is still running. Check that command; this is not an HQ verify wait.";
const VERIFY_TEXT =
  "A-1 finished and has waited 5 min for HQ verify: no devd verify runs for it. Check why and start or tell the Engineer.";

class PaneRunner extends StubRunner {
  pane_ = DONE;
  override async pane() {
    return ok(this.pane_);
  }
  reading: { quiet_s: number; tool_running: boolean | null } = { quiet_s: 0, tool_running: false };
  override async activity() {
    return ok(this.reading);
  }
}

/** A base that refuses the key reaches here: the test fails by assertion above, never by a crash. */
const failed = (): never => {
  throw new Error("config");
};

/** `minutes` undefined writes 5, so old timings hold; null writes no value (the built-in default). */
function world(minutes?: number | null) {
  const clock = new FakeClock(T0);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const row = (id: string, name: string, role: "em" | "engineer", card: string | null) =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: card,
      project: role === "em" ? null : "p",
      machine: "local",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: T0,
    });
  row("em1", "em", "em", null);
  row("e1", "eng:A-1", "engineer", "A-1");
  store.setIdleSince("e1", T0);
  const path = join(tempDir(), "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      projects: { p: { repo: "/r/o/p" } },
      ...(minutes === null ? {} : { tick: { waiting_wake_min: minutes ?? 5 } }),
    }),
  );
  const loaded = loadConfig(path);
  expect(loaded.ok).toBe(true);
  if (!loaded.ok) return failed();
  const runner = new PaneRunner();
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const verifyLive: {
    call: NonNullable<TickCtx["seams"]["worker"]["verifyLive"]>;
  } = {
    call: async () => ok({ result: "live", running: false }),
  };
  const ctx: TickCtx = {
    config: loaded.value,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: {},
    seams: {
      scan: async () => ({ ...nothing, stdout: JSON.stringify({ rows: [] }) }),
      raiseCap: async () => nothing,
      spawn: async () => nothing,
      worker: {
        live: unexpected,
        stopUnit: unexpected,
        verifyLive: (alias, card) => verifyLive.call(alias, card),
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => nothing,
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const at = async (sec: number) => {
    clock.advance(T0 + sec * 1000 - clock.now());
    await tickProject("p", ctx, async (project, pass) => {
      await wakeWaitingEngineers(pass, project);
      return [];
    });
  };
  const wakes = () =>
    store.messagesOf(["em"]).filter((m) => m.to_addr === "em" && m.text.includes("HQ verify"));
  const marks = () => store.eventsOfKind("tick.waiting-mark").length;
  const cleared = () => store.eventsOfKind("tick.waiting-clear").length;
  return { store, runner, verifyLive, lockDir: life.lockDir, at, wakes, marks, cleared };
}

describe("paneReport", () => {
  test("reads the report of an idle pane and nothing from a busy or empty one", async () => {
    const mod = await import("../../../src/tick/waiting-pane.ts").catch(() => null);
    expect(mod?.paneReport).toBeDefined();
    const paneReport = (t: string) => mod?.paneReport(t);
    expect(paneReport(DONE)).toBe("The change is committed. Next: devd verify.");
    expect(paneReport(BUSY)).toBeNull();
    expect(paneReport(`${RULE}\n❯ \n${RULE}`)).toBeNull();
    expect(paneReport("")).toBeNull();
  });
});

describe("waiting Engineer wake", () => {
  test("starts at the first mark: no wake at 4:59 after it, one at 5:00 with card and minutes", async () => {
    const w = world();
    w.store.setIdleSince("e1", T0 + 100_000);
    await w.at(100);
    await w.at(100 + 299);
    expect(w.wakes()).toHaveLength(0);
    await w.at(100 + 300);
    expect(w.wakes()).toHaveLength(1);
    expect(w.wakes()[0]?.text).toContain("A-1");
    expect(w.wakes()[0]?.text).toContain("5 min");
    await w.at(100 + 3000);
    expect(w.wakes()).toHaveLength(1);
  });

  test("a pane report with a background tool still running wakes once with the tool text", async () => {
    const w = world();
    // The idle deadline stays in the future, so only the pane wake can fire.
    w.store.setIdleSince("e1", T0 + 500_000);
    w.runner.reading = { quiet_s: 400, tool_running: true };
    await w.at(100);
    await w.at(100 + 350);
    expect(w.wakes()).toHaveLength(1);
    expect(w.wakes()[0]?.text).toBe(TOOL_TEXT);
    expect(w.store.eventsOfKind("tick.waiting-wake")).toHaveLength(1);
    expect(w.store.eventsOfKind("tick.idle-wake")).toHaveLength(0);
  });

  test("a pane report with no tool running wakes with the verify text", async () => {
    const w = world();
    w.store.setIdleSince("e1", T0 + 500_000);
    await w.at(100);
    await w.at(100 + 350);
    expect(w.wakes()).toHaveLength(1);
    expect(w.wakes()[0]?.text).toBe(VERIFY_TEXT);
  });

  test("uses tick.waiting_wake_min", async () => {
    const w = world(2);
    await w.at(0);
    await w.at(119);
    expect(w.wakes()).toHaveLength(0);
    await w.at(120);
    expect(w.wakes()).toHaveLength(1);
  });

  test("the same report starts no second episode; a new report does", async () => {
    const w = world();
    await w.at(0);
    await w.at(300);
    expect(w.wakes()).toHaveLength(1);
    const admitted = w.store.admitVerify(CARD).admitted;
    await w.at(310);
    w.store.settleVerify(CARD, admitted ?? 0, false);
    await w.at(320);
    await w.at(900);
    expect(w.wakes()).toHaveLength(1);
    w.runner.pane_ = OTHER;
    w.store.setIdleSince("e1", T0 + 1_000_000);
    await w.at(1000);
    await w.at(1300);
    expect(w.wakes()).toHaveLength(2);
  });

  test("a verify that starts and ends between ticks clears the mark and the report stays quiet", async () => {
    const w = world();
    await w.at(0);
    expect(w.marks()).toBe(1);
    const admitted = w.store.admitVerify(CARD).admitted;
    w.store.settleVerify(CARD, admitted ?? 0, false);
    await w.at(60);
    expect(w.cleared()).toBe(1);
    await w.at(3600);
    expect(w.wakes()).toHaveLength(0);
    expect(w.marks()).toBe(1);
  });

  test("a running verify clears the mark; after it ends the same report starts nothing", async () => {
    const w = world();
    await w.at(0);
    const admitted = w.store.admitVerify(CARD).admitted;
    await w.at(60);
    expect(w.cleared()).toBe(1);
    w.store.settleVerify(CARD, admitted ?? 0, false);
    await w.at(120);
    await w.at(3600);
    expect(w.wakes()).toHaveLength(0);
    expect(w.marks()).toBe(1);
  });

  test("the state decides: a report with none of the usual words is marked; an ask, an outcome or a busy session are not", async () => {
    const p = world();
    p.runner.pane_ = PLAIN;
    await p.at(0);
    expect(p.marks()).toBe(1);
    const asked = world();
    asked.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: "tl:p",
      text: "q",
    });
    await asked.at(0);
    expect(asked.marks()).toBe(0);
    const done = world();
    done.store.appendEvent("card.done", { session: "e1", card: "A-1" });
    await done.at(0);
    expect(done.marks()).toBe(0);
    const working = world();
    working.store.setIdleSince("e1", null);
    await working.at(0);
    await working.at(3600);
    expect(working.marks()).toBe(0);
    expect(working.wakes()).toHaveLength(0);
    const w = world();
    w.runner.pane_ = long("one");
    await w.at(0);
    w.runner.pane_ = long("two");
    await w.at(60);
    await w.at(120);
    expect(w.marks()).toBe(2);
  });

  test("work in the pane clears the mark", async () => {
    const w = world();
    await w.at(0);
    expect([w.marks(), w.cleared()]).toEqual([1, 0]);
    w.runner.pane_ = BUSY;
    w.store.setIdleSince("e1", null);
    await w.at(60);
    expect([w.marks(), w.cleared()]).toEqual([1, 1]);
    w.runner.pane_ = DONE;
    await w.at(3600);
    expect(w.marks()).toBe(1);
    expect(w.wakes()).toHaveLength(0);
  });

  test("a card move clears the mark", async () => {
    const w = world();
    await w.at(0);
    expect([w.marks(), w.cleared()]).toEqual([1, 0]);
    w.store.appendEvent("card.moved", { card: "A-1", state: "in_review" });
    await w.at(3600);
    expect([w.marks(), w.cleared()]).toEqual([1, 1]);
    expect(w.wakes()).toHaveLength(0);
  });

  test("a gone session clears the mark", async () => {
    const w = world();
    await w.at(0);
    expect([w.marks(), w.cleared()]).toEqual([1, 0]);
    w.store.recordSessionExit("e1", "stop");
    await w.at(60);
    expect([w.marks(), w.cleared()]).toEqual([1, 1]);
    await w.at(3600);
    expect(w.wakes()).toHaveLength(0);
  });

  test("a busy pane or a running verify is never marked", async () => {
    const busy = world();
    busy.runner.pane_ = BUSY;
    busy.store.setIdleSince("e1", null);
    await busy.at(0);
    await busy.at(3600);
    expect(busy.marks()).toBe(0);
    expect(busy.wakes()).toHaveLength(0);
    const verifying = world();
    verifying.store.admitVerify(CARD);
    await verifying.at(0);
    await verifying.at(3600);
    expect(verifying.marks()).toBe(0);
    expect(verifying.wakes()).toHaveLength(0);
  });
});

const idleWorld = (minutes?: number | null) => {
  const w = world(minutes);
  w.runner.pane_ = DONE;
  return w;
};
const idleWakes = (w: ReturnType<typeof world>) => w.wakes();

describe("idle Engineer wake", () => {
  test("wakes once at 5:00 after idle_since with card and minutes, never before", async () => {
    const w = idleWorld();
    for (let s = 0; s <= 270; s += 30) await w.at(s);
    expect(idleWakes(w)).toHaveLength(0);
    await w.at(299);
    expect(idleWakes(w)).toHaveLength(0);
    await w.at(300);
    expect(idleWakes(w)).toHaveLength(1);
    expect(idleWakes(w)[0]?.text).toContain("A-1");
    expect(idleWakes(w)[0]?.text).toContain("5 min");
  });

  test("an Engineer with a background tool still running gets one wake with the tool text", async () => {
    const w = idleWorld();
    w.runner.reading = { quiet_s: 400, tool_running: true };
    await w.at(299);
    expect(idleWakes(w)).toHaveLength(0);
    await w.at(300);
    await w.at(900);
    expect(idleWakes(w)).toHaveLength(1);
    expect(idleWakes(w)[0]?.text).toBe(TOOL_TEXT);
    expect(idleWakes(w)[0]?.text).not.toContain("HQ verify:");
    expect(w.store.eventsOfKind("tick.idle-wake")).toHaveLength(1);
  });

  test("an unreadable tool state no longer blocks the wake", async () => {
    const w = idleWorld();
    w.runner.reading = { quiet_s: 400, tool_running: null };
    await w.at(300);
    await w.at(900);
    expect(w.store.eventsOfKind("tick.idle-wake")).toHaveLength(1);
    expect(idleWakes(w)).toHaveLength(1);
  });

  test("a runner read error wakes once with the verify text", async () => {
    const w = idleWorld();
    w.runner.activity = failed;
    await w.at(300);
    await w.at(900);
    expect(w.store.eventsOfKind("tick.idle-wake")).toHaveLength(1);
    expect(idleWakes(w)).toHaveLength(1);
    expect(idleWakes(w)[0]?.text).toBe(VERIFY_TEXT);
  });

  test("an Engineer that only messaged the TL is woken at 5:00", async () => {
    const w = idleWorld();
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "eng:A-1",
      to: "tl:p",
      text: "done",
    });
    await w.at(299);
    expect(idleWakes(w)).toHaveLength(0);
    await w.at(300);
    expect(idleWakes(w)).toHaveLength(1);
  });

  test("a verify admitted after idle_since stops the wake", async () => {
    const w = idleWorld();
    w.store.settleVerify(CARD, w.store.admitVerify(CARD).admitted ?? 0, false);
    await w.at(360);
    expect(idleWakes(w)).toHaveLength(0);
  });

  test("a verify admitted before idle_since and still open stops the wake", async () => {
    const w = idleWorld();
    w.store.admitVerify(CARD);
    w.store.setIdleSince("e1", T0 + 60_000);
    await w.at(60 + 360);
    expect(idleWakes(w)).toHaveLength(0);
  });

  test("an unanswered ask stops the wake", async () => {
    const w = idleWorld();
    w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: "tl:p",
      text: "q",
    });
    await w.at(360);
    expect(idleWakes(w)).toHaveLength(0);
  });

  test("card.done and card.blocked stop the wake", async () => {
    for (const kind of ["card.done", "card.blocked"]) {
      const w = idleWorld();
      w.store.appendEvent(kind, { session: "e1", card: "A-1" });
      await w.at(360);
      expect(idleWakes(w)).toHaveLength(0);
    }
  });

  test("a cleared idle_since stops the wake", async () => {
    const w = idleWorld();
    w.store.setIdleSince("e1", null);
    await w.at(360);
    expect(idleWakes(w)).toHaveLength(0);
  });

  test("a gone session stops the wake", async () => {
    const w = idleWorld();
    w.store.recordSessionExit("e1", "stop");
    await w.at(360);
    expect(idleWakes(w)).toHaveLength(0);
  });

  test("wakes once per idle_since; a new idle_since wakes again", async () => {
    const w = idleWorld();
    await w.at(300);
    await w.at(330);
    await w.at(900);
    expect(idleWakes(w)).toHaveLength(1);
    w.store.setIdleSince("e1", T0 + 1000_000);
    await w.at(1000 + 299);
    expect(idleWakes(w)).toHaveLength(1);
    await w.at(1000 + 300);
    expect(idleWakes(w)).toHaveLength(2);
  });

  test("a pane wake of the same idle_since leaves no idle wake: one message", async () => {
    const w = world();
    await w.at(100);
    w.store.setIdleSince("e1", T0 + 110_000);
    await w.at(400);
    expect(w.store.eventsOfKind("tick.waiting-wake")).toHaveLength(1);
    expect(w.wakes()).toHaveLength(1);
    await w.at(500);
    await w.at(900);
    expect(w.store.eventsOfKind("tick.idle-wake")).toHaveLength(0);
    expect(w.wakes()).toHaveLength(1);
  });

  test("an idle wake first then a pane report sends no pane wake: one message", async () => {
    const w = idleWorld();
    await w.at(300);
    expect(w.wakes()).toHaveLength(1);
    w.runner.pane_ = DONE;
    await w.at(310);
    await w.at(1000);
    expect(w.wakes()).toHaveLength(1);
  });

  test("reads no pane and runs no ssh call once the idle wake has fired", async () => {
    const w = idleWorld();
    let calls = 0;
    const counted = async (): Promise<never> => {
      calls += 1;
      throw new Error("unexpected call");
    };
    await w.at(300);
    expect(idleWakes(w)).toHaveLength(1);
    w.runner.pane = counted;
    w.runner.activity = counted;
    w.runner.status = counted;
    w.runner.machineSessions = counted;
    await w.at(301);
    await w.at(330);
    await w.at(600);
    expect(calls).toBe(0);
    expect(idleWakes(w)).toHaveLength(1);
  });

  test("an open pane mark does not hold back the idle wake, and the pane wake stays silent", async () => {
    const w = idleWorld();
    w.runner.pane_ = DONE;
    await w.at(60);
    expect(w.marks()).toBe(1);
    w.store.setIdleSince("e1", T0 - 240_000);
    await w.at(61);
    expect(idleWakes(w)).toHaveLength(1);
    await w.at(400);
    expect(idleWakes(w)).toHaveLength(1);
  });

  test("a pane that shows work gets no idle wake, also when verifyLive cannot be read", async () => {
    const w = idleWorld();
    w.runner.pane_ = BUSY;
    w.verifyLive.call = async () => err({ kind: "no-answer", detail: "could not be read" });
    await w.at(300);
    expect(idleWakes(w)).toHaveLength(0);
    expect(w.store.eventsOfKind("tick.idle-wake")).toHaveLength(0);
    expect(w.store.messagesOf(["em"]).filter((m) => m.from_addr === "tick")).toHaveLength(0);
  });

  test("a failed pane read gets no wake; a readable finished pane at the next tick sends one", async () => {
    const w = idleWorld();
    w.runner.pane = async () => {
      throw new Error("ssh");
    };
    await w.at(300);
    expect(idleWakes(w)).toHaveLength(0);
    expect(w.store.eventsOfKind("tick.idle-wake")).toHaveLength(0);
    w.runner.pane = async () => ok(DONE);
    await w.at(330);
    expect(idleWakes(w)).toHaveLength(1);
    expect(w.store.eventsOfKind("tick.idle-wake")).toHaveLength(1);
  });

  test("with no tick.waiting_wake_min the idle wake waits 30 minutes", async () => {
    const w = idleWorld(null);
    await w.at(0);
    await w.at(1799);
    expect(idleWakes(w)).toHaveLength(0);
    expect(w.store.eventsOfKind("tick.idle-wake")).toHaveLength(0);
    await w.at(1800);
    expect(idleWakes(w)).toHaveLength(1);
    expect(idleWakes(w)[0]?.text).toContain("30 min");
    expect(w.store.eventsOfKind("tick.idle-wake")).toHaveLength(1);
    await w.at(2400);
    expect(idleWakes(w)).toHaveLength(1);
  });

  test("uses tick.waiting_wake_min", async () => {
    const w = idleWorld(2);
    for (const s of [30, 60, 90, 119]) {
      await w.at(s);
      expect(idleWakes(w)).toHaveLength(0);
    }
    await w.at(120);
    expect(idleWakes(w)).toHaveLength(1);
  });
});

describe("tick.waiting_wake_min", () => {
  test("accepts a positive number and refuses zero, a negative and a non-number with the key name", () => {
    const good = join(tempDir(), "config.json");
    writeFileSync(good, JSON.stringify({ tick: { waiting_wake_min: 2 } }));
    expect(loadConfig(good).ok).toBe(true);
    for (const bad of [0, -1, "5"]) {
      const path = join(tempDir(), "config.json");
      writeFileSync(path, JSON.stringify({ tick: { waiting_wake_min: bad } }));
      const r = loadConfig(path);
      expect(!r.ok && r.error.kind === "invalid" && r.error.problems.map((p) => p.key)).toEqual([
        "tick.waiting_wake_min",
      ]);
    }
  });
});

describe("wake checks the host that runs the Engineer", () => {
  type Live = NonNullable<TickCtx["seams"]["worker"]["verifyLive"]>;
  const hostSays = (w: ReturnType<typeof world>, live: Live) => {
    const calls: string[] = [];
    w.verifyLive.call = async (alias, card) => {
      calls.push(`${alias}/${card}`);
      return live(alias, card);
    };
    return calls;
  };
  const running: Live = async () => ok({ result: "live", running: true });
  const none: Live = async () => ok({ result: "live", running: false });
  const unreadable: Live = async () => err({ kind: "no-answer", detail: "ssh timed out" });

  /** Runs the passes up to the moment a wake is due on one path; returns the later pass times. */
  const cases = (
    name: string,
    wakeKind: string,
    setup: () => ReturnType<typeof world>,
    due: (w: ReturnType<typeof world>) => Promise<number>,
  ) => {
    test(`${name}: no wake while the host shows a verify of the card`, async () => {
      const w = setup();
      const calls = hostSays(w, running);
      const t = await due(w);
      await w.at(t + 3600);
      expect(w.wakes()).toHaveLength(0);
      expect(calls).toContain("local/A-1");
    });

    test(`${name}: a park made during the host read stops the wake`, async () => {
      const w = setup();
      hostSays(w, async () => {
        recordPark(w.store, { card: "A-1", project: "p", reason: "late", by: "em", until: null });
        return ok({ result: "live", running: false });
      });
      const t = await due(w);
      await w.at(t + 3600);
      expect(w.wakes()).toHaveLength(0);
      expect(w.store.eventsOfKind(`tick.${wakeKind}`)).toHaveLength(0);
    });

    test(`${name}: one wake when the host shows no verify`, async () => {
      const w = setup();
      hostSays(w, none);
      const t = await due(w);
      await w.at(t + 3600);
      await w.at(t + 7200);
      expect(w.wakes()).toHaveLength(1);
      expect(w.wakes()[0]?.text).toBe(
        "A-1 finished and has waited 5 min for HQ verify: no devd verify runs for it. Check why and start or tell the Engineer.",
      );
    });

    test(`${name}: the wake names a host that could not be read`, async () => {
      const w = setup();
      hostSays(w, unreadable);
      const t = await due(w);
      await w.at(t + 299);
      expect(w.wakes()).toHaveLength(0);
      expect(w.store.eventsOfKind(`tick.${wakeKind}`)).toHaveLength(0);
      await w.at(t + 300);
      expect(w.wakes()).toHaveLength(1);
      expect(w.wakes()[0]?.text).toBe(
        "A-1 finished and has waited 10 min for HQ verify: the verify state is unknown (the host local could not be read: ssh timed out). Check why and start or tell the Engineer.",
      );
    });
  };
  const idleDue = async (w: ReturnType<typeof world>) => {
    await w.at(0);
    await w.at(300);
    return 300;
  };
  // The pane mark is made at 0 s. A later idle turn puts the idle wake past 300 s, so only the
  // pane wake is due at 300 s.
  const paneDue = async (w: ReturnType<typeof world>) => {
    await w.at(0);
    w.store.setIdleSince("e1", T0 + 200_000);
    await w.at(300);
    return 300;
  };
  test("a live verify marker on HQ stops both wakes without a host call", async () => {
    const w = idleWorld();
    writeMarker(w.lockDir, "A-1", process.pid, T0);
    await w.at(0);
    await w.at(3600);
    expect(w.wakes()).toHaveLength(0);
  });
  cases("idle path", "idle-wake", () => idleWorld(), idleDue);
  cases("pane path", "waiting-wake", () => world(), paneDue);
});
