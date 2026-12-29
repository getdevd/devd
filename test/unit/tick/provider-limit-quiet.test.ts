/** While a provider is held, no rule acts on the sessions at its limit; the end sends one message. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { appendHold, releaseHold } from "../../../src/core/provider-hold.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { type SessionRow, Store } from "../../../src/core/store.ts";
import { recoverSessionsLocked } from "../../../src/sessions/lifecycle.ts";
import type {
  PaneReading,
  ScanReads,
  SessionError,
  SessionRef,
  SessionStatus,
} from "../../../src/sessions/runner.ts";
import { nudgeIdleEngineer, stopIdleEngineer } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { retroPass } from "../../../src/tick/retro.ts";
import { stopNoProgress } from "../../../src/tick/watchdog.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Loaded by name, so a tree without them fails the assertions below, not the import.
const step = await import("../../../src/tick/provider-limit.ts").catch(() => null);
const providerLimit: NonNullable<typeof step>["providerLimit"] =
  step?.providerLimit ?? (async () => undefined);
const quiet = await import("../../../src/sessions/limit-quiet.ts").catch(() => null);
const idleAfterHold: NonNullable<typeof quiet>["idleAfterHold"] =
  quiet?.idleAfterHold ?? ((_deps, _row, idle) => idle);
const leftForLimit: NonNullable<typeof quiet>["leftForLimit"] =
  quiet?.leftForLimit ?? (() => false);

const T0 = Date.UTC(2026, 11, 24, 10, 0, 0);
const HOUR = 3_600_000;
const LIMIT = "5-hour limit reached ∙ resets 3pm (UTC)";
const RULE = "─".repeat(30);
const PROMPT = `${RULE}\n❯ \n${RULE}\n`;
const DIALOG = `${RULE}\n  Esc to cancel\n❯ \n${RULE}\n`;

type RowInput = Parameters<Store["insertSession"]>[0];

class Screen extends StubRunner {
  readonly screens = new Map<string, string>();
  readonly keys: [string, string][] = [];
  override async scan(
    sessions?: readonly SessionRef[],
  ): Promise<Result<ScanReads[], SessionError>> {
    return ok(
      (sessions ?? []).map((s) => ({
        sessionId: s.sessionId,
        status: ok<SessionStatus>("running"),
        activity: ok<PaneReading>({ quiet_s: 600, tool_running: false }),
        idle: ok(null),
        pane: ok(this.screens.get(s.sessionId) ?? PROMPT),
      })),
    );
  }
  override async activity(): Promise<Result<PaneReading, SessionError>> {
    return ok({ quiet_s: 600, tool_running: false });
  }
  override async pane(s?: SessionRef): Promise<Result<string, SessionError>> {
    return ok(this.screens.get(s?.sessionId ?? "") ?? PROMPT);
  }
  override async sendKeys(
    s?: SessionRef,
    keys?: { readonly text: string } | "Enter" | "Escape" | "Down" | "Up",
  ): Promise<Result<void, SessionError>> {
    this.keys.push([s?.sessionId ?? "", typeof keys === "string" ? keys : (keys?.text ?? "")]);
    return keys === undefined ? err({ kind: "keys-failed", detail: "none" }) : ok(undefined);
  }
}

const rowOf = (n: number, name: string, role: SessionRow["role"], extra = {}): RowInput => ({
  session_id: `00000000-0000-4000-8000-00000000000${n}`,
  name,
  role,
  card_id: role === "engineer" ? name.slice(4) : null,
  project: role === "operator" ? null : "p1",
  machine: "hq",
  runtime: "claude",
  handle: `00000000-0000-4000-8000-00000000000${n}`,
  status: "running",
  cwd: "/w",
  started_at: 1_000,
  ...extra,
});

function world(opts: { dbPath?: string } = {}) {
  const dir = tempDir("devd-limit-quiet-");
  const clock = new FakeClock(T0);
  const path = opts.dbPath ?? join(dir, "devd.db");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new Screen();
  const rows = {
    eng: rowOf(1, "eng:A-1", "engineer", { cwd: dir }),
    ver: rowOf(2, "ver:A-2", "engineer", { cwd: dir, verifier: true }),
    retro: rowOf(3, "retro:2026-12-24", "retro", { cwd: dir }),
    tl: rowOf(4, "tl:p1", "tl", { cwd: dir }),
    ops: rowOf(5, "ops", "operator", { cwd: dir }),
    other: rowOf(6, "eng:A-6", "engineer", { cwd: dir, runtime: "codex" }),
  };
  for (const r of Object.values(rows)) {
    store.insertSession(r);
    runner.status_.set(r.session_id, "running");
  }
  const config = Config.parse({ claude_model: "m", watchdog: { minutes: 30, idle_minutes: 10 } });
  const life = { store, runner, clock, lockDir: join(dir, "l"), rolesDir: join(dir, "r"), config };
  const ctx = { store, life, config, tally: newTally(), failed: false };
  const go = (ms: number) => clock.advance(ms);
  const idleAll = () => {
    for (const r of Object.values(rows)) {
      store.setIdleSince(r.session_id, clock.now() - 2 * HOUR);
      store.restartProgress(r.session_id);
    }
  };
  return { dir, path, clock, store, runner, rows, ctx, life, config, go, idleAll };
}

type World = ReturnType<typeof world>;

/** Every rule of the card, run once. */
async function rules(w: World, recover = true): Promise<void> {
  await nudgeIdleEngineer(w.ctx, "p1");
  await stopIdleEngineer(w.ctx, "p1");
  await stopNoProgress(w.ctx, "p1");
  await retroPass(
    {
      config: w.config,
      store: w.store,
      env: {},
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      stop: async (row, rule, why) => {
        w.store.appendEvent("test.retro-stop", { session: row.session_id, rule, why });
        return null;
      },
      fail: () => undefined,
    },
    w.clock.now(),
  );
  await nudgeStalledPrompts({
    store: w.store,
    runner: w.runner,
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    quiet: (row) => leftForLimit(w.life, row),
  });
  if (recover) await recoverSessionsLocked(w.life, {});
}

const nonStarts = (w: World) => ({
  stops: w.runner.stops,
  resumes: w.runner.resumes,
  keys: w.runner.keys,
  messages: w.store.eventsOfKind("session.nudged").length,
  retroStops: w.store.eventsOfKind("test.retro-stop").length,
  parks: w.store.eventsOfKind("card.parked").length,
});

describe("rules during a hold", () => {
  test("no rule acts on a session of the held provider; the other provider is handled", async () => {
    const w = world();
    appendHold(w.store, {
      tool: "claude",
      until: T0 + 5 * HOUR,
      probe_at: null,
      source: "session",
      text: LIMIT,
    });
    w.idleAll();
    w.go(4 * HOUR);
    const row = w.store.getSession(w.rows.eng.session_id);
    if (row === null) throw new Error("no row");
    expect(leftForLimit(w.life, row)).toBe(true);
    await rules(w);
    await rules(w);
    expect(nonStarts(w)).toEqual({
      stops: [w.rows.other.session_id],
      resumes: [],
      keys: [],
      messages: 0,
      retroStops: 0,
      parks: 1,
    });
    expect(w.store.eventsOfKind("card.parked").map((e) => e.data.card)).toEqual(["A-6"]);
    for (const r of [w.rows.eng, w.rows.ver, w.rows.retro, w.rows.tl, w.rows.ops])
      expect(w.store.getSession(r.session_id)?.status, r.name).toBe("running");
  });

  test("an install with workers leaves nothing alone", () => {
    const w = world();
    appendHold(w.store, {
      tool: "claude",
      until: T0 + 5 * HOUR,
      probe_at: null,
      source: "session",
      text: LIMIT,
    });
    const row = w.store.getSession(w.rows.eng.session_id);
    if (row === null) throw new Error("no row");
    const config = Config.parse({ claude_model: "m", hq: { host: "h", user: "u", key: "/k" } });
    expect(leftForLimit({ ...w.life, config }, row)).toBe(false);
  });
});

describe("the end of a hold", () => {
  /** Two sessions at the limit: a plain prompt, and a dialog. */
  async function limited(w: World) {
    const { eng, ops } = w.rows;
    w.runner.screens.set(eng.session_id, `work\n${LIMIT}\n${PROMPT}`);
    w.runner.screens.set(ops.session_id, `work\n${LIMIT}\n${DIALOG}`);
    w.idleAll();
    await providerLimit(w.ctx);
    expect(w.store.eventsOfKind("session.limit-seen")).toHaveLength(2);
  }
  const goOn = (w: World, name: string) =>
    w.store.messagesOf([name]).filter((m) => m.message_kind === "session-nudge");

  test("each session that showed the limit gets one message; the clocks start again", async () => {
    const w = world();
    await limited(w);
    w.go(6 * HOUR);
    await providerLimit(w.ctx);
    await providerLimit(w.ctx);
    expect(goOn(w, "eng:A-1")).toHaveLength(1);
    expect(goOn(w, "ops")).toHaveLength(1);
    expect(goOn(w, "tl:p1")).toHaveLength(0);
    expect(w.store.eventsOfKind("tick.hold-over")).toHaveLength(1);
    expect(w.store.getSession(w.rows.eng.session_id)?.idle_since).toBe(w.clock.now());
    expect(w.store.progressAt(w.rows.tl.session_id)).toBe(w.clock.now());
    // The dialog gets one Escape, the plain prompt none.
    expect(w.runner.keys).toEqual([[w.rows.ops.session_id, "Escape"]]);
    const row = w.store.getSession(w.rows.eng.session_id);
    if (row === null) throw new Error("no row");
    expect(leftForLimit(w.life, row)).toBe(false);
    // The clocks start again at the end of the hold, so no clock rule of the pass stops a session.
    await rules(w, false);
    expect(w.runner.stops).toEqual([w.rows.other.session_id]);
  });

  test("a step cut off inside its transaction, run again, sends one message", async () => {
    const w = world();
    await limited(w);
    w.go(6 * HOUR);
    const real = w.store.addDevdMessage.bind(w.store);
    let calls = 0;
    w.store.addDevdMessage = (m) => {
      if (++calls === 2) throw new Error("cut off");
      return real(m);
    };
    await expect(providerLimit(w.ctx)).rejects.toThrow("cut off");
    expect(goOn(w, "eng:A-1")).toHaveLength(0);
    expect(w.store.eventsOfKind("tick.hold-over")).toHaveLength(0);
    w.store.addDevdMessage = real;
    await providerLimit(w.ctx);
    await providerLimit(w.ctx);
    expect(goOn(w, "eng:A-1")).toHaveLength(1);
    expect(goOn(w, "ops")).toHaveLength(1);
  });

  test("a store opened again sends no second message", async () => {
    const w = world();
    await limited(w);
    w.go(6 * HOUR);
    await providerLimit(w.ctx);
    w.store.close();
    const again = Store.open(w.path, w.clock);
    if (!again.ok) throw new Error(again.error.kind);
    await providerLimit({ ...w.ctx, store: again.value, life: { ...w.life, store: again.value } });
    const sent = again.value
      .messagesOf(["eng:A-1"])
      .filter((m) => m.message_kind === "session-nudge");
    expect(sent).toHaveLength(1);
    expect(again.value.eventsOfKind("tick.hold-over")).toHaveLength(1);
  });

  test("a hold that is cleared by hand ends the same way", async () => {
    const w = world();
    await limited(w);
    releaseHold(w.store, "claude", "manual");
    await providerLimit(w.ctx);
    expect(goOn(w, "eng:A-1")).toHaveLength(1);
  });
});

import { mkdirSync, writeFileSync } from "node:fs";
// Each rule below has a control: the same state with no hold makes the rule act, so the case
// with a hold proves the guard and not a rule that was never going to act.
import { typeIntoRow } from "../../../src/cli/pane-typing.ts";
import { loadConfig } from "../../../src/core/config.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { nudgeStalledPrompts } from "../../../src/sessions/stalled-prompt.ts";
import { tellStalledVerifies } from "../../../src/sessions/stalled-verify.ts";
import { type Bound, runAudit } from "../../../src/tick/audit.ts";
import { type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { retroStep } from "../../../src/tick/retro.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { wakeIdleTl } from "../../../src/tick/tl-wake.ts";
import { wakeWaitingEngineers } from "../../../src/tick/waiting-wake.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { boxOf, EMPTY } from "../../helpers/pane-fixtures.ts";

const NOW = 1_800_000_000_000;
const SEC = 1000;
const MIN = 60_000;
const nothing = { exitCode: 0, stdout: "", stderr: "" };
const unexpected = async (): Promise<never> => {
  throw new Error("not scripted");
};

/** A one-machine world whose full project pass (`produceRules`) runs against scripted panes. */
function ruleWorld(config: object, hold: boolean) {
  const home = tempDir();
  mkdirSync(join(home, ".devd", "waits"), { recursive: true });
  const waitsDir = join(home, ".devd", "waits");
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const panes = new Map<string, string>();
  const stops: string[] = [];
  const keys: string[] = [];
  const typed: string[] = [];
  const live: SessionRunner = {
    start: unexpected,
    usage: async () => ok(null),
    buckets: async () => ok(null),
    idle: async () => ok(1000),
    machineSessions: unexpected,
    outsideWork: unexpected,
    detach: unexpected,
    once: unexpected,
    resume: async () => {
      stops.push("resume");
      return ok(undefined);
    },
    stop: async (ref) => {
      stops.push(ref.sessionId);
      return ok("stopped");
    },
    status: async () => ok("running"),
    activity: async () => ok({ quiet_s: 600, tool_running: false }),
    pane: async (ref) => ok(panes.get(ref.sessionId) ?? EMPTY),
    sendKeys: async (ref, key) => {
      if (key === "Escape") keys.push(ref.sessionId);
      if (typeof key === "object") {
        panes.set(ref.sessionId, boxOf(key.text));
        typed.push(ref.sessionId);
      } else if (key === "Enter") panes.set(ref.sessionId, EMPTY);
      return ok(undefined);
    },
  };
  const deps = depsFor(
    { home, clock, env: {} },
    () => {},
    () => {},
  );
  const configPath = join(home, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({ projects: { p: { repo: "/r/o/p" } }, tick: {}, ...config }),
  );
  const loaded = loadConfig(configPath);
  if (!loaded.ok) throw new Error("config");
  const life = {
    store,
    runner: live,
    runnerFor: () => live,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(home, "locks"),
    rolesDir: join(home, "roles"),
    ensure: async () => ok(undefined),
    waitsDir,
    typeInto: async (
      row: SessionRow,
      text: string,
      onSubmitted?: () => void,
    ): Promise<string | null> => {
      const res = await typeIntoRow(deps, store, live, row, [], [], text, onSubmitted);
      if (res === null) return null;
      return "refused" in res ? res.refused : `${res.failed.step}: ${res.failed.detail}`;
    },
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
      worker: { live: unexpected, stopUnit: unexpected },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => nothing,
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const row = (
    id: string,
    name: string,
    role: SessionRow["role"],
    more: Partial<Parameters<Store["insertSession"]>[0]> = {},
  ) =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: role === "engineer" ? "A-1" : null,
      project: role === "em" ? null : "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: 1,
      ...more,
    });
  if (hold)
    appendHold(store, {
      tool: "claude",
      until: NOW + 5 * 60 * MIN,
      probe_at: null,
      source: "session",
      text: LIMIT,
    });
  const pass = async () => {
    await tickProject("p", ctx, produceRules);
  };
  return { store, clock, ctx, row, pass, panes, stops, keys, typed, live, deps, life };
}

/** Runs `act` for the control and for the hold; the control must act, the hold must not. */
async function guarded(act: (hold: boolean) => Promise<number>): Promise<void> {
  // The control acts with no hold, so the case with a hold proves the guard.
  expect(await act(false)).toBeGreaterThan(0);
  expect(await act(true)).toBe(0);
}

const quietConfig = (watchdog: object) => ({ watchdog });

describe("each rule leaves a session at its limit alone", () => {
  test("the parent-mail wake does not type into an idle TL", () =>
    guarded(async (hold) => {
      const w = ruleWorld({}, hold);
      w.row("tl1", "tl:p", "tl");
      w.store.setIdleSince("tl1", NOW - 120 * SEC);
      w.store.addMessage({
        kind: "session-tell",
        type: "message",
        from: "owner",
        to: "tl:p",
        text: "hi",
      });
      await w.pass();
      return w.typed.length;
    }));

  test("the idle nudge of an Engineer is not queued", () =>
    guarded(async (hold) => {
      const w = ruleWorld(quietConfig({ minutes: 0, idle_minutes: 0 }), hold);
      w.row("e1", "eng:A-1", "engineer");
      w.store.setIdleSince("e1", NOW - 400 * SEC);
      await w.pass();
      return w.store.eventsOfKind("session.nudged").length;
    }));

  test("the idle stop after two nudges does not stop an Engineer", () =>
    guarded(async (hold) => {
      const w = ruleWorld(quietConfig({ minutes: 0, idle_minutes: 0 }), hold);
      w.row("e1", "eng:A-1", "engineer");
      for (let i = 0; i < 2; i++) {
        w.store.setIdleSince("e1", NOW);
        w.store.takeNudge("e1", ["eng:A-1", "e1"], 2);
      }
      w.store.setIdleSince("e1", NOW - 400 * SEC);
      await w.pass();
      return w.stops.length;
    }));

  test("the no-progress stop does not stop an Engineer or park its card", () =>
    guarded(async (hold) => {
      const w = ruleWorld(quietConfig({ minutes: 30, idle_minutes: 0 }), hold);
      w.row("e1", "eng:A-1", "engineer");
      await w.pass();
      return w.stops.length + w.store.eventsOfKind("card.parked").length;
    }));

  test("the idle-no-work nudge and stop leave an Engineer alone", () =>
    guarded(async (hold) => {
      const w = ruleWorld(quietConfig({ minutes: 0, idle_minutes: 10 }), hold);
      w.row("e1", "eng:A-1", "engineer");
      await w.pass();
      return w.store.eventsOfKind("tick.idle-nudged").length + w.stops.length;
    }));

  test("the stop of a landed card does not stop its Engineer", () =>
    guarded(async (hold) => {
      const w = ruleWorld(quietConfig({ minutes: 0, idle_minutes: 0 }), hold);
      w.row("e1", "eng:A-1", "engineer", { started_at: NOW - 60 * MIN });
      w.store.appendEvent("card.landed", { card: "A-1" });
      w.store.appendEvent("card.closeout-posted", { card: "A-1" });
      await w.pass();
      return w.stops.length;
    }));

  test("the wake of the EM for a waiting Engineer is not sent", () =>
    guarded(async (hold) => {
      const w = ruleWorld(quietConfig({ minutes: 0, idle_minutes: 0 }), hold);
      w.row("e1", "eng:A-1", "engineer");
      w.store.setIdleSince("e1", NOW - 90 * MIN);
      w.panes.set("e1", `⏺ The change is committed. Next: devd verify.\n\n${EMPTY}`);
      await wakeWaitingEngineers(w.ctx, "p");
      return w.store.eventsOfKind("tick.idle-wake").length;
    }));

  test("a verifier that handed its edit over is not released", () =>
    guarded(async (hold) => {
      const w = ruleWorld(quietConfig({ minutes: 0, idle_minutes: 0 }), hold);
      w.row("v1", "ver:A-1", "engineer", { verifier: true });
      w.row("e1", "eng:A-1", "engineer", { status: "gone" });
      w.store.setIdleSince("v1", NOW - 60 * SEC);
      w.store.appendEvent("verify.edit-handoff", {
        card: "A-1",
        project: "p",
        message: 1,
        from: "x",
        verifier: "v1",
        engineer: "e1",
      });
      await w.pass();
      return w.stops.filter((s) => s === "v1").length;
    }));
});

const BUSY = "a\nb\nc\nd\ne\nesc to interrupt\n";

describe("the other rules leave a session at its limit alone", () => {
  test("a retro that idled for 5 minutes is not stopped", () =>
    guarded(async (hold) => {
      const w = ruleWorld({ retro: { enabled: true } }, hold);
      w.row("r1", "retro:2026-12-27", "retro", { card_id: null });
      w.store.setIdleSince("r1", NOW - 400 * SEC);
      const ended: string[] = [];
      await retroStep(
        {
          config: w.ctx.config,
          store: w.store,
          env: {},
          spawn: async () => nothing,
          stop: async (row) => {
            ended.push(row.session_id);
            return null;
          },
          fail: () => undefined,
        },
        NOW,
      );
      return ended.length;
    }));

  test("the audit keeps no still time for a pane of a session at its limit", () =>
    guarded(async (hold) => {
      const w = ruleWorld({}, hold);
      w.row("tl1", "tl:p", "tl");
      w.store.addMessage({
        kind: "session-tell",
        type: "message",
        from: "x",
        to: "tl:p",
        text: "x",
      });
      w.panes.set("tl1", BUSY);
      const bound: Bound = async (work) => ({ done: true, value: await work });
      await runAudit(w.ctx, bound);
      w.clock.advance(11 * MIN);
      await runAudit(w.ctx, bound);
      // A still pane keeps its first time; during a hold the time starts again at each pass.
      const since = w.store.auditStall("tl1")?.since ?? w.clock.now();
      return since < w.clock.now() ? 1 : 0;
    }));

  test("the stalled-verify alarm is not sent for a quiet Engineer", () =>
    guarded(async (hold) => {
      const w = ruleWorld({}, hold);
      w.row("e1", "eng:A-1", "engineer");
      await tellStalledVerifies({
        store: w.store,
        runner: w.live,
        clock: w.clock,
        lockDir: w.life.lockDir,
        quiet: (row) => leftForLimit(w.life, row),
        capIdle: (row, idle) => idleAfterHold(w.life, row, idle),
      });
      return w.store.messagesOf(["tl:p"]).length;
    }));

  test("the stalled-prompt nudge sends no Escape to a TL", () =>
    guarded(async (hold) => {
      const w = ruleWorld({}, hold);
      w.row("tl1", "tl:p", "tl");
      w.panes.set("tl1", "Do you want to proceed?\n❯ 1. Yes\n");
      await nudgeStalledPrompts({
        store: w.store,
        runner: w.live,
        tell: async () => nothing,
        quiet: (row) => leftForLimit(w.life, row),
        capIdle: (row, idle) => idleAfterHold(w.life, row, idle),
      });
      return w.keys.length;
    }));

  test("typeIntoRow types nothing into the pane", () =>
    guarded(async (hold) => {
      const w = ruleWorld({}, hold);
      w.row("tl1", "tl:p", "tl");
      const row = w.store.getSession("tl1");
      if (row === null) throw new Error("no row");
      await typeIntoRow(w.deps, w.store, w.live, row, [], [], "go on");
      return w.typed.length;
    }));

  test("the recovery pass types no pointer into a session with mail", () =>
    guarded(async (hold) => {
      const w = ruleWorld({}, hold);
      w.row("tl1", "tl:p", "tl");
      w.store.setIdleSince("tl1", NOW - 600 * SEC);
      w.store.addMessage({
        kind: "session-tell",
        type: "message",
        from: "owner",
        to: "tl:p",
        text: "hi",
      });
      w.clock.advance(30 * MIN);
      await recoverSessionsLocked(w.life, {});
      return w.typed.length + w.stops.length;
    }));

  test("the idle-TL wake reads no worker box", () =>
    guarded(async (hold) => {
      const w = ruleWorld({}, hold);
      Object.assign(w.ctx.config, { machines: { hq: { slots: 4 }, w1: { slots: 2 } } });
      w.row("tl1", "tl:p", "tl");
      w.store.setIdleSince("tl1", NOW - 300 * SEC);
      let reads = 0;
      const ctx: TickCtx = {
        ...w.ctx,
        boxCounts: new Map(),
        seams: {
          ...w.ctx.seams,
          worker: {
            live: async () => {
              reads++;
              return err({ kind: "unknown-verb", detail: "scripted" });
            },
            stopUnit: unexpected,
          },
        },
      };
      await wakeIdleTl(ctx, "p", []);
      return reads;
    }));
});

describe("no idle or stall limit counts the time of the hold", () => {
  test("the stall alarm of a poll waits for a new quiet spell after the hold", async () => {
    const w = ruleWorld({}, false);
    w.row("e1", "eng:A-1", "engineer");
    appendHold(w.store, {
      tool: "claude",
      until: NOW + 5 * MIN,
      probe_at: null,
      source: "session",
      text: LIMIT,
    });
    w.clock.advance(7 * MIN);
    // The transcript says the session was idle for 1000 s; the hold made up most of that.
    const poll = () =>
      tellStalledVerifies({
        store: w.store,
        runner: w.live,
        clock: w.clock,
        lockDir: w.life.lockDir,
        quiet: (row) => leftForLimit(w.life, row),
        capIdle: (row, idle) => idleAfterHold(w.life, row, idle),
      });
    await providerLimit(w.ctx);
    expect(w.store.eventsOfKind("tick.hold-over")).toHaveLength(1);
    await poll();
    expect(w.store.messagesOf(["tl:p"])).toEqual([]);
    w.clock.advance(6 * MIN);
    await poll();
    expect(w.store.messagesOf(["tl:p"])).toHaveLength(1);
  });

  test("the still time of the audit starts again when the hold ends", async () => {
    const w = ruleWorld({}, false);
    w.row("tl1", "tl:p", "tl");
    w.store.addMessage({ kind: "session-tell", type: "message", from: "x", to: "tl:p", text: "x" });
    w.panes.set("tl1", BUSY);
    const bound: Bound = async (work) => ({ done: true, value: await work });
    appendHold(w.store, {
      tool: "claude",
      until: NOW + 12 * MIN,
      probe_at: null,
      source: "session",
      text: LIMIT,
    });
    await runAudit(w.ctx, bound);
    const first = w.store.auditStall("tl1")?.since;
    expect(first).toBe(w.clock.now());
    w.clock.advance(14 * MIN);
    await providerLimit(w.ctx);
    expect(w.store.auditStall("tl1")?.since).toBe(w.clock.now());
    await runAudit(w.ctx, bound);
    expect(w.store.auditStall("tl1")?.since).toBe(w.clock.now());
    w.clock.advance(11 * MIN);
    await runAudit(w.ctx, bound);
    expect(w.store.auditStall("tl1")?.since).toBe(w.clock.now() - 11 * MIN);
  });
});
