import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { openSessionDeps } from "../../../src/cli/sessions.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { VERSION } from "../../../src/core/version.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRef, SessionRunner } from "../../../src/sessions/runner.ts";
import { TickCallError } from "../../../src/tick/calls.ts";
import { emSteps } from "../../../src/tick/escalate.ts";
import {
  type FlagWritten,
  newTally,
  recordFlag,
  type TickCtx,
  tickProject,
} from "../../../src/tick/pass.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { boxOf, EMPTY } from "../../helpers/pane-fixtures.ts";
import { tempDir } from "../../helpers/tmp.ts";

const TL = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const EM = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const BASE = { claude_model: "claude-opus-5-5", machines: { hq: { slots: 4 } } };

const flag = (card: string, text = `${card} is blocked: R`): FlagWritten => ({
  card,
  key: `${card}:blocked`,
  text,
});
const A1 = flag("A-1");

/** A tech lead's pane: an empty prompt box, and every key sent is recorded. */
class PaneRunner implements SessionRunner {
  readonly keysCalls: ({ readonly text: string } | "Enter" | "Escape" | "Down" | "Up")[] = [];
  readonly panes = new Map<string, string>();
  /** The text typed and not yet entered: the box shows it. */
  readonly held = new Map<string, string>();
  readonly paneCalls: { sessionId: string; lines: number; styled: boolean }[] = [];
  async pane(
    ref: SessionRef,
    lines: number,
    opts?: { readonly styled?: boolean },
  ): Promise<Result<string, { kind: "pane-failed"; detail: string }>> {
    this.paneCalls.push({ sessionId: ref.sessionId, lines, styled: opts?.styled === true });
    const held = this.held.get(ref.sessionId);
    const text = held === undefined ? this.panes.get(ref.sessionId) : boxOf(held);
    return text === undefined ? err({ kind: "pane-failed", detail: "no pane" }) : ok(text);
  }
  async activity() {
    return ok({ quiet_s: 0, tool_running: false });
  }
  // Nothing else may be called: the tell command types into a pane and stores a message.
  start = async (): Promise<never> => {
    throw new Error("unexpected start");
  };
  resume = this.start;
  stop = this.start;
  status = this.start;
  usage = this.start;
  buckets = this.start;
  idle = this.start;
  machineSessions = this.start;
  outsideWork = this.start;
  detach = this.start;
  once = this.start;
  readonly keysTo: string[] = [];
  async sendKeys(
    ref: SessionRef,
    keys: { readonly text: string } | "Enter" | "Escape" | "Down" | "Up",
  ) {
    this.keysTo.push(ref.sessionId);
    this.keysCalls.push(keys);
    if (keys === "Enter") this.held.delete(ref.sessionId);
    else if (typeof keys !== "string") this.held.set(ref.sessionId, keys.text);
    return ok(undefined);
  }
}

const restores: (() => void)[] = [];
afterEach(() => {
  for (const r of restores.splice(0).reverse()) r();
});

type Opts = {
  tick?: Record<string, unknown>;
  tl?: "up" | "gone" | "none";
  em?: "up" | "gone" | "none";
  failTell?: boolean;
  failNotice?: { on: boolean };
  failCapTell?: { on: boolean };
  deferCapTell?: { on: boolean };
  failCapEvent?: { on: boolean };
};

/** Loaded inside each test, so a base without `tickEscalation` fails by assertion. */
async function escalationOf() {
  const mod = await import("../../../src/core/config.ts");
  expect(mod.tickEscalation).toBeDefined();
  return mod.tickEscalation;
}

async function rig(o: Opts = {}) {
  const tickEscalation = await escalationOf();
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const configPath = join(home, ".devd", "config.json");
  writeFileSync(configPath, JSON.stringify({ ...BASE, tick: o.tick ?? {} }));
  const loaded = loadConfig(configPath);
  expect(loaded.ok).toBe(true);
  if (!loaded.ok) throw new Error("config refused");
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(1_000);
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const live = new PaneRunner();
  const seat = (id: string, name: string, role: "tl" | "em", state: "up" | "gone" | "none") => {
    if (state === "none") return;
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: null,
      project: role === "tl" ? "p" : null,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1_000,
    });
    live.panes.set(id, EMPTY);
    if (state === "gone") store.recordSessionExit(id, null);
  };
  seat(TL, "tl:p", "tl", o.tl ?? "up");
  seat(EM, "em", "em", o.em ?? "up");

  const trace: string[] = [];
  const addMessage = Store.prototype.addMessage;
  Store.prototype.addMessage = function (this: Store, ...args: Parameters<Store["addMessage"]>) {
    if (o.failTell === true) throw new Error("store is full");
    return addMessage.apply(this, args);
  };
  restores.push(() => {
    Store.prototype.addMessage = addMessage;
  });

  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => live,
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
  };
  const tell = async (argv: readonly string[], before?: () => void): Promise<CommandResult> => {
    before?.();
    let stdout = "";
    let stderr = "";
    // The real tick tags a tell to the owner (src/cli/tick.ts); the push rules need it.
    const [verb = "", to = "", text, ...rest] = argv;
    const sent =
      to === "owner" && text !== undefined ? [verb, to, `BLOCKED: ${text}`, ...rest] : argv;
    const exitCode = await main(sent, {
      ...deps,
      noRecover: true,
      out: (t) => {
        stdout += t;
      },
      err: (t) => {
        stderr += t;
      },
    });
    return { exitCode, stdout, stderr };
  };
  const opened2 = openSessionDeps(deps, "tick");
  if (!opened2.ok) throw new Error(opened2.error);
  const life = opened2.value;
  const guarded = new Proxy(life.store, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      if (prop === "appendEvent")
        return (kind: string, data: Parameters<Store["appendEvent"]>[1]) => {
          if (kind === "tick.notice" && o.failNotice?.on === true) throw new Error("db locked");
          if (kind === "tick.notice-cap" && o.failCapEvent?.on === true)
            throw new Error("cap write failed");
          const id = target.appendEvent(kind, data);
          trace.push(`written ${kind}`);
          return id;
        };
      return value.bind(target);
    },
  });
  // The test may change the order between passes; the ctx sees the same object.
  const { to, afterTicks, noticesPerHour } = tickEscalation(loaded.value);
  const escalation = { to: [...to], afterTicks, noticesPerHour };
  const tells: string[][] = [];
  const makeCtx = (): TickCtx => ({
    config: loaded.value,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: (body) => body(),
    lockLost: null,
    store: guarded,
    life,
    version: "0.0.0",
    env: {},
    seams: {
      scan: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
      raiseCap: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation,
    tell: async (argv, before) => {
      before?.();
      trace.push(`tell ${argv[1]}`);
      tells.push([...argv]);
      if (o.deferCapTell?.on === true && argv[2]?.startsWith("devd tick cap:"))
        throw new TickCallError("tell: the pass already started 6 tells", true);
      if (o.failCapTell?.on === true && argv[2]?.startsWith("devd tick cap:"))
        return { exitCode: 1, stdout: "", stderr: "no" };
      return tell(argv);
    },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  });
  // Every pass builds its own context over the same store: nothing is kept in memory.
  let ctx = makeCtx();

  type Rec = Record<string, unknown>;
  const events = (...kinds: string[]): Rec[] =>
    store.eventsOfKind(...kinds).map((e): Rec => ({ ...e.data }));
  const stored = () =>
    store
      .messagesOf(["tl:p", "em", "owner"])
      .map((m): [string, string, string] => [
        m.from_addr,
        m.to_addr,
        m.text.replace(/^BLOCKED: /, ""),
      ]);
  const mark = () => ({
    notices: events("tick.notice").length,
    skipped: events("tick.level-skipped").length,
    errors: events("tick.error").length,
    runs: events("tick.run").length,
    messages: stored().length,
    keys: live.keysCalls.length,
    panes: live.paneCalls.length,
  });
  /**
   * One pass whose rules write exactly `flags`. Returns everything the pass left behind, as
   * plain records: the `tick.run`, notices, skipped levels and errors it wrote, the messages
   * it stored, and the keys and pane reads it made (each with its session).
   */
  const passIn = async (project: string, ...flags: FlagWritten[]) => {
    const m = mark();
    ctx = makeCtx();
    await tickProject(project, ctx, async (p, c) => {
      const written: FlagWritten[] = [];
      for (const f of flags) {
        const w = recordFlag(c, p, f);
        if (w !== null) written.push(w);
      }
      return written;
    });
    return {
      runs: events("tick.run").slice(m.runs),
      notices: events("tick.notice").slice(m.notices),
      skipped: events("tick.level-skipped").slice(m.skipped),
      errors: events("tick.error").slice(m.errors),
      messages: stored().slice(m.messages),
      keys: live.keysCalls.slice(m.keys).map((k, i) => [live.keysTo[m.keys + i], k]),
      panes: live.paneCalls.slice(m.panes).map((c) => [c.sessionId, c.lines, c.styled]),
    };
  };
  const pass = (...flags: FlagWritten[]) => passIn("p", ...flags);
  const exitId = (name: string): number | null => {
    const hit = events("session.exit").findIndex((e) => e.name === name);
    return hit < 0 ? null : (store.eventsOfKind("session.exit")[hit]?.id ?? null);
  };
  return { pass, passIn, events, stored, live, trace, store, escalation, exitId, clock, tells };
}

const ERR_TELL = "store is full";
const ERR_OWNER_TELL =
  "tell owner failed (exit 75): devd tell: retry: nothing was stored: store is full";
const STOP = ["--class", "BLOCKED", "--owner-must-clear"];
const T = "devd tick: A-1 is blocked: R";
/** The same notice at level em: it also carries the steps for a notice about a card. */
const TEM = `${T}${emSteps("p", "A-1")}`;

/** The `tick.run` of a pass that wrote `keys` and `notices` notices and `errors` errors. */
const run = (keys: string[], notices: number, errors = 0) => ({
  project: "p",
  flag_keys: keys,
  rows: 0,
  acted: 0,
  flags: keys.length,
  notices,
  errors,
  ...(errors > 0 ? { error_events: errors } : {}),
  unreachable: [],
  version: VERSION,
});
const note = (level: string, key: string, card: string | null, to: string, text: string) => ({
  project: "p",
  key,
  level,
  card,
  to,
  text,
});
const skip = (key: string, level: string, address: string) => ({ key, level, address });
/** What a pass leaves behind; what a test does not name is empty. */
const left = (over: Record<string, unknown>) => ({
  runs: [],
  notices: [],
  skipped: [],
  errors: [],
  messages: [],
  keys: [],
  panes: [],
  ...over,
});
/** A pass that wrote `keys` and told nobody. */
const quiet = (keys: string[]) => left({ runs: [run(keys, 0)] });
const K1 = "A-1:blocked";
const K2 = "B-2:blocked";
const queuedTo = (to: string, text: string) => ({ messages: [["owner", to, text]] });

describe("config", () => {
  const load = (tick: unknown) => {
    const path = join(tempDir(), "config.json");
    writeFileSync(path, JSON.stringify({ ...BASE, tick }));
    return loadConfig(path);
  };
  test("defaults and refusals", async () => {
    const tickEscalation = await escalationOf();
    const d = load({});
    if (!d.ok) throw new Error("refused");
    expect(tickEscalation(d.value)).toEqual({
      to: ["tl", "em", "owner"],
      afterTicks: 3,
      noticesPerHour: 10,
    });
    const kept = load({ escalate_to: ["tl", "owner"] });
    if (!kept.ok) throw new Error("refused");
    expect(tickEscalation(kept.value).to).toEqual(["tl", "owner"]);
    for (const bad of [
      { escalate_to: [] },
      { escalate_to: ["tl", "tl"] },
      { escalate_to: ["eng"] },
      { escalate_after_ticks: 0 },
      { notices_per_hour: 0 },
      { notices_per_hour: 2.5 },
    ])
      expect(load(bad).ok).toBe(false);
    expect(load({ escalate_to: ["owner"], escalate_after_ticks: 1 }).ok).toBe(true);
    expect(load({ escalate_to: ["tl", "em", "owner"] }).ok).toBe(true);
  });
});

describe("escalation levels", () => {
  test("tl gone: owner first with one down report; a second episode adds no report", async () => {
    const r = await rig({ tick: { escalate_to: ["tl", "owner"] }, tl: "gone" });
    const down = `down:tl:p:${r.exitId("tl:p")}`;
    const report = note("owner", down, null, "owner", "devd tick: tl:p is down");
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 2)],
        notices: [report, note("owner", K1, "A-1", "owner", T)],
        skipped: [skip(`${K1}:tl`, "tl", "tl:p"), skip(down, "tl", "tl:p")],
        messages: [
          ["owner", "owner", "devd tick: tl:p is down"],
          ["owner", "owner", T],
        ],
      }),
    );
    const B = "devd tick: B-2 is blocked: R";
    expect(await r.pass(A1, flag("B-2"))).toEqual(
      left({
        runs: [run([K1, K2], 1)],
        notices: [note("owner", K2, "B-2", "owner", B)],
        skipped: [skip(`${K2}:tl`, "tl", "tl:p")],
        messages: [["owner", "owner", B]],
      }),
    );
  });

  test("default chain: tl 1, em 4, owner 7", async () => {
    const r = await rig();
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 1)],
        notices: [note("tl", K1, "A-1", "tl:p", T)],
        ...queuedTo("tl:p", T),
      }),
    );
    for (let i = 0; i < 2; i++) expect(await r.pass(A1)).toEqual(quiet([K1]));
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 1)],
        notices: [note("em", K1, "A-1", "em", TEM)],
        ...queuedTo("em", TEM),
      }),
    );
    for (let i = 0; i < 2; i++) expect(await r.pass(A1)).toEqual(quiet([K1]));
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 1)],
        notices: [note("owner", K1, "A-1", "owner", T)],
        ...queuedTo("owner", T),
      }),
    );
    expect(await r.pass(A1)).toEqual(quiet([K1]));
  });

  test("default chain, em gone: owner on tick 4 with one em down report", async () => {
    const r = await rig({ em: "gone" });
    const dem = `down:em:${r.exitId("em")}`;
    await r.pass(A1);
    for (let i = 0; i < 2; i++) await r.pass(A1);
    const fourth = await r.pass(A1);
    expect(fourth.notices).toEqual([
      note("owner", dem, null, "owner", "devd tick: em is down"),
      note("owner", K1, "A-1", "owner", T),
    ]);
  });

  test("default chain, tl down and em up: em before owner, one tl down report", async () => {
    const r = await rig({ tl: "gone" });
    const dtl = `down:tl:p:${r.exitId("tl:p")}`;
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 2)],
        notices: [
          note("em", dtl, null, "em", "devd tick: tl:p is down"),
          note("em", K1, "A-1", "em", TEM),
        ],
        skipped: [skip(`${K1}:tl`, "tl", "tl:p"), skip(dtl, "tl", "tl:p")],
        messages: [
          ["owner", "em", "devd tick: tl:p is down"],
          ["owner", "em", TEM],
        ],
      }),
    );
  });

  test("tl and em gone: owner hears of both on the first notice", async () => {
    const r = await rig({ tick: { escalate_to: ["tl", "em", "owner"] }, tl: "gone", em: "gone" });
    const dtl = `down:tl:p:${r.exitId("tl:p")}`;
    const dem = `down:em:${r.exitId("em")}`;
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 3)],
        notices: [
          note("owner", dtl, null, "owner", "devd tick: tl:p is down"),
          note("owner", dem, null, "owner", "devd tick: em is down"),
          note("owner", K1, "A-1", "owner", T),
        ],
        skipped: [
          skip(`${K1}:tl`, "tl", "tl:p"),
          skip(`${K1}:em`, "em", "em"),
          skip(dtl, "tl", "tl:p"),
          skip(dem, "em", "em"),
        ],
        messages: [
          ["owner", "owner", "devd tick: tl:p is down"],
          ["owner", "owner", "devd tick: em is down"],
          ["owner", "owner", T],
        ],
      }),
    );
  });

  test("tl up and em gone: tl on 1, owner on 4 with one em down report", async () => {
    const r = await rig({ tick: { escalate_to: ["tl", "em", "owner"] }, em: "none" });
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 1)],
        notices: [note("tl", K1, "A-1", "tl:p", T)],
        ...queuedTo("tl:p", T),
      }),
    );
    for (let i = 0; i < 2; i++) expect(await r.pass(A1)).toEqual(quiet([K1]));
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 2)],
        notices: [
          note("owner", "down:em:none", null, "owner", "devd tick: em is down"),
          note("owner", K1, "A-1", "owner", T),
        ],
        skipped: [skip(`${K1}:em`, "em", "em"), skip("down:em:none", "em", "em")],
        messages: [
          ["owner", "owner", "devd tick: em is down"],
          ["owner", "owner", T],
        ],
      }),
    );
  });

  test("order em, tl, owner with two ticks", async () => {
    const r = await rig({ tick: { escalate_to: ["em", "tl", "owner"], escalate_after_ticks: 2 } });
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 1)],
        notices: [note("em", K1, "A-1", "em", TEM)],
        ...queuedTo("em", TEM),
      }),
    );
    expect(await r.pass(A1)).toEqual(quiet([K1]));
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 1)],
        notices: [note("tl", K1, "A-1", "tl:p", T)],
        ...queuedTo("tl:p", T),
      }),
    );
    expect(await r.pass(A1)).toEqual(quiet([K1]));
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 1)],
        notices: [note("owner", K1, "A-1", "owner", T)],
        ...queuedTo("owner", T),
      }),
    );
  });
});

describe("order changes", () => {
  test("a level that has a notice for the key is not used again", async () => {
    const r = await rig({ tick: { escalate_to: ["tl", "owner"], escalate_after_ticks: 1 } });
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 1)],
        notices: [note("tl", K1, "A-1", "tl:p", T)],
        ...queuedTo("tl:p", T),
      }),
    );
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 1)],
        notices: [note("owner", K1, "A-1", "owner", T)],
        ...queuedTo("owner", T),
      }),
    );
    r.escalation.to = ["owner", "tl"];
    for (let i = 0; i < 2; i++) expect(await r.pass(A1)).toEqual(quiet([K1]));
  });
});

describe("closing", () => {
  test("a flag that stops ends the chain", async () => {
    const r = await rig({ tick: { escalate_to: ["tl", "owner"] } });
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 1)],
        notices: [note("tl", K1, "A-1", "tl:p", T)],
        ...queuedTo("tl:p", T),
      }),
    );
    for (let i = 0; i < 5; i++) expect(await r.pass()).toEqual(quiet([]));
  });

  test("owner only: one notice, nothing more", async () => {
    const r = await rig({ tick: { escalate_to: ["owner"] } });
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 1)],
        notices: [note("owner", K1, "A-1", "owner", T)],
        ...queuedTo("owner", T),
      }),
    );
    for (let i = 0; i < 5; i++) expect(await r.pass(A1)).toEqual(quiet([K1]));
  });

  test("a gap breaks the run; owner comes on pass 5, not 4", async () => {
    const r = await rig({ tick: { escalate_to: ["tl", "owner"], escalate_after_ticks: 2 } });
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 1)],
        notices: [note("tl", K1, "A-1", "tl:p", T)],
        ...queuedTo("tl:p", T),
      }),
    );
    expect(await r.pass()).toEqual(quiet([]));
    expect(await r.pass(A1)).toEqual(quiet([K1]));
    expect(await r.pass(A1)).toEqual(quiet([K1]));
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 1)],
        notices: [note("owner", K1, "A-1", "owner", T)],
        ...queuedTo("owner", T),
      }),
    );
  });
});

describe("text", () => {
  test("control characters become spaces", async () => {
    const r = await rig({ tick: { escalate_to: ["owner"] } });
    const sent = "devd tick: A-1 is blocked: a b c d e f\u0080g";
    expect(
      await r.pass(flag("A-1", "A-1 is blocked: a\nb\u0007c\u0000d\u001fe\u007ff\u0080g")),
    ).toEqual(
      left({
        runs: [run([K1], 1)],
        notices: [note("owner", K1, "A-1", "owner", sent)],
        ...queuedTo("owner", sent),
      }),
    );
  });
});

describe("recordFlag", () => {
  test("one event for a key in a project; both calls return the flag and count", () => {
    const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_800_000_000_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const ctx = { failed: false, tally: newTally(), store };
    const f = flag("A-1");
    expect(recordFlag(ctx, "p", f)).toBe(f);
    expect(recordFlag(ctx, "p", f)).toBe(f);
    expect(store.eventsOfKind("tick.flag").map((e) => e.data)).toEqual([
      { project: "p", card: "A-1", key: f.key, text: f.text },
    ]);
    expect(ctx.tally).toMatchObject({ flags: 2, flagKeys: [f.key, f.key] });
    expect(recordFlag(ctx, "q", f)).toBe(f);
    expect(store.eventsOfKind("tick.flag").map((e) => e.data.project)).toEqual(["p", "q"]);
    store.close();
  });
});

describe("failures", () => {
  test("notice first; a failed tell keeps it and no tl retry", async () => {
    const r = await rig({ tick: { escalate_to: ["tl", "owner"] }, failTell: true });
    const first = await r.pass(A1);
    expect(first).toEqual(
      left({
        runs: [run([K1], 1, 1)],
        notices: [note("tl", K1, "A-1", "tl:p", T)],
        errors: [
          { project: "p", card: "A-1", stage: "escalate", error: ERR_TELL, version: VERSION },
        ],
      }),
    );
    // The notice append completes before the tell starts.
    expect(r.trace.filter((t) => t === "written tick.notice" || t.startsWith("tell "))).toEqual([
      "written tick.notice",
      "tell tl:p",
    ]);
    for (let i = 0; i < 2; i++) expect(await r.pass(A1)).toEqual(quiet([K1]));
    // The store works again for the owner level on pass 4.
    restores.pop()?.();
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 1)],
        notices: [note("owner", K1, "A-1", "owner", T)],
        ...queuedTo("owner", T),
      }),
    );
    expect(r.trace.filter((t) => t === "tell tl:p").length).toBe(1);
  });

  for (const level of ["em", "owner"])
    test(`a failed tell at ${level} is one escalate error and the notice stays`, async () => {
      const r = await rig({ tick: { escalate_to: [level] }, failTell: true });
      const first = await r.pass(A1);
      expect(first.errors).toEqual([
        {
          project: "p",
          card: "A-1",
          stage: "escalate",
          error: level === "owner" ? ERR_OWNER_TELL : ERR_TELL,
          version: VERSION,
        },
      ]);
      expect(first.notices).toEqual([note(level, K1, "A-1", level, level === "em" ? TEM : T)]);
      for (let i = 0; i < 2; i++) expect(await r.pass(A1)).toEqual(quiet([K1]));
    });

  test("a notice that cannot be written delivers nothing and is retried", async () => {
    const failNotice = { on: true };
    const r = await rig({ failNotice });
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 0, 1)],
        errors: [
          { project: "p", card: "A-1", stage: "escalate", error: "db locked", version: VERSION },
        ],
      }),
    );
    failNotice.on = false;
    expect(await r.pass(A1)).toEqual(
      left({
        runs: [run([K1], 1)],
        notices: [note("tl", K1, "A-1", "tl:p", T)],
        ...queuedTo("tl:p", T),
      }),
    );
    expect(await r.pass(A1)).toEqual(quiet([K1]));
  });
});

describe("notice cap", () => {
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  type Rig = Awaited<ReturnType<typeof rig>>;
  const fl = (n: number): FlagWritten => flag(`C-${n}`);
  const capLine = (project: string, n: number, cap: number) =>
    `devd tick cap: ${project} held notices: ${n} sent in the last hour, cap ${cap}`;
  const ownerArgvs = (r: Rig) => r.tells.filter((t) => t[2]?.startsWith("devd tick cap:"));
  let seeded = 0;
  const seedNotice = (r: Rig, project?: string, level = "tl", key = `seed-${++seeded}`) =>
    r.store.appendEvent("tick.notice", { ...(project ? { project } : {}), key, level });
  const seedCap = (r: Rig, project: string) => r.store.appendEvent("tick.notice-cap", { project });
  const keysOf = (events: Record<string, unknown>[]) => events.map((e) => String(e.key));
  const OWNER = { escalate_to: ["owner"] };

  test("five flags, cap 3: three go, the owner hears once, nothing is lost", async () => {
    const r = await rig({ tick: { notices_per_hour: 3, escalate_after_ticks: 10 } });
    const flags = [1, 2, 3, 4, 5].map(fl);
    const first = await r.pass(...flags);
    expect(keysOf(first.notices)).toEqual(["C-1:blocked", "C-2:blocked", "C-3:blocked"]);
    expect(first.notices.every((n) => n.project === "p")).toBe(true);
    expect(r.tells.filter((t) => t[1] === "tl:p").length).toBe(3);
    expect(ownerArgvs(r)).toEqual([["tell", "owner", capLine("p", 3, 3), ...STOP]]);
    expect(r.events("tick.notice-cap")).toEqual([{ project: "p" }]);
    const again = await r.pass(...flags);
    expect(again.notices).toEqual([]);
    expect(r.tells.filter((t) => t[1] === "tl:p").length).toBe(3);
    expect(ownerArgvs(r).length).toBe(1);
    r.clock.advance(3601_000);
    const later = await r.pass(...flags);
    expect(keysOf(later.notices)).toEqual(["C-4:blocked", "C-5:blocked"]);
    expect(ownerArgvs(r).length).toBe(1);
    expect((await r.pass(...flags)).notices).toEqual([]);
  });

  test("a flag held for three passes is first told at the first level", async () => {
    const r = await rig({ tick: { notices_per_hour: 1, escalate_after_ticks: 1 } });
    await r.pass(fl(1));
    for (let i = 0; i < 3; i++) expect((await r.pass(fl(1), fl(2))).notices).toEqual([]);
    r.clock.advance(HOUR);
    expect((await r.pass(fl(2))).notices.map((n) => [n.key, n.level])).toEqual([
      ["C-2:blocked", "tl"],
    ]);
  });

  test("a held level-up writes nothing, then exactly one notice at the next level", async () => {
    const r = await rig({
      tick: { notices_per_hour: 1, escalate_after_ticks: 1, escalate_to: ["tl", "em", "owner"] },
    });
    expect((await r.pass(fl(1))).notices.map((n) => n.level)).toEqual(["tl"]);
    const held = await r.pass(fl(1));
    expect(held.notices).toEqual([]);
    expect(held.keys).toEqual([]);
    r.clock.advance(HOUR);
    expect((await r.pass(fl(1))).notices.map((n) => n.level)).toEqual(["em"]);
    expect((await r.pass(fl(1))).notices).toEqual([]);
  });

  test("the cap is per project, each project tells the owner once", async () => {
    const r = await rig({ tick: { notices_per_hour: 3, ...OWNER } });
    for (const n of [1, 2, 3]) await r.passIn("a", fl(n));
    expect(keysOf((await r.passIn("b", fl(4))).notices)).toEqual(["C-4:blocked"]);

    const s = await rig({ tick: { notices_per_hour: 1, ...OWNER } });
    const flagsOf = { a: [fl(1), fl(2)], b: [fl(3), fl(4)] };
    expect(keysOf((await s.passIn("a", ...flagsOf.a)).notices)).toEqual(["C-1:blocked"]);
    expect(keysOf((await s.passIn("b", ...flagsOf.b)).notices)).toEqual(["C-3:blocked"]);
    expect(ownerArgvs(s)).toEqual([
      ["tell", "owner", capLine("a", 1, 1), ...STOP],
      ["tell", "owner", capLine("b", 1, 1), ...STOP],
    ]);
    expect(s.events("tick.notice-cap")).toEqual([{ project: "a" }, { project: "b" }]);
    await s.passIn("a", ...flagsOf.a);
    await s.passIn("b", ...flagsOf.b);
    expect(ownerArgvs(s).length).toBe(2);
  });

  test("every level and a failed delivery counts", async () => {
    const r = await rig({ tick: { notices_per_hour: 3, ...OWNER } });
    for (const level of ["tl", "em", "owner"]) seedNotice(r, "a", level);
    expect((await r.passIn("a", fl(1))).notices).toEqual([]);
    expect(ownerArgvs(r)).toEqual([["tell", "owner", capLine("a", 3, 3), ...STOP]]);
    const f = await rig({ tick: { notices_per_hour: 1, ...OWNER }, failTell: true });
    await f.pass(fl(1));
    expect(f.events("tick.notice").length).toBe(1);
    expect((await f.pass(fl(2))).notices).toEqual([]);
  });

  test("a down report takes a slot; the flag's own notice waits for the next", async () => {
    const r = await rig({ tick: { notices_per_hour: 2 }, tl: "gone" });
    seedNotice(r, "p", "owner");
    const first = await r.pass(fl(1));
    expect(first.notices.map((n) => n.text)).toEqual(["devd tick: tl:p is down"]);
    expect(r.events("tick.notice-cap")).toEqual([{ project: "p" }]);
    r.clock.advance(HOUR + 1000);
    expect(keysOf((await r.pass(fl(1))).notices)).toEqual(["C-1:blocked"]);
    expect((await r.pass(fl(1))).notices).toEqual([]);
  });

  test("a held down report is retried and delivered later", async () => {
    const r = await rig({ tick: { notices_per_hour: 1 }, tl: "gone" });
    seedNotice(r, "p", "owner");
    expect((await r.pass(fl(1))).notices).toEqual([]);
    r.clock.advance(HOUR);
    expect((await r.pass(fl(1))).notices.map((n) => n.text)).toEqual(["devd tick: tl:p is down"]);
    r.clock.advance(HOUR);
    expect(keysOf((await r.pass(fl(1))).notices)).toEqual(["C-1:blocked"]);
  });

  test("the window rolls: notices leave one by one", async () => {
    const r = await rig({ tick: { notices_per_hour: 3, ...OWNER } });
    const sent: string[][] = [];
    for (const minute of [0, 20, 40]) {
      r.clock.advance(minute === 0 ? 0 : 20 * MIN);
      seedNotice(r, "p", "tl");
    }
    r.clock.advance(10 * MIN);
    sent.push(keysOf((await r.pass(fl(1), fl(2))).notices));
    r.clock.advance(10 * MIN);
    sent.push(keysOf((await r.pass(fl(1), fl(2))).notices));
    r.clock.advance(20 * MIN);
    sent.push(keysOf((await r.pass(fl(1), fl(2))).notices));
    expect(sent).toEqual([[], ["C-1:blocked"], ["C-2:blocked"]]);
  });

  test("the owner line repeats only after 3600 s, not 3599 s", async () => {
    const r = await rig({ tick: { notices_per_hour: 1, ...OWNER } });
    seedCap(r, "p");
    r.clock.advance(30 * MIN);
    seedNotice(r, "p");
    r.clock.advance(30 * MIN - 1000);
    await r.pass(fl(1));
    expect(ownerArgvs(r)).toEqual([]);
    r.clock.advance(1000);
    await r.pass(fl(1));
    expect(ownerArgvs(r)).toEqual([["tell", "owner", capLine("p", 1, 1), ...STOP]]);
    expect(r.events("tick.notice-cap").length).toBe(2);
  });

  test("history in the store holds a new context to the cap", async () => {
    const r = await rig({ tick: { notices_per_hour: 3, ...OWNER } });
    r.clock.advance(HOUR);
    for (let i = 0; i < 3; i++) seedNotice(r, "p");
    seedCap(r, "p");
    r.clock.advance(10 * MIN);
    expect((await r.pass(fl(1))).notices).toEqual([]);
    expect(r.tells).toEqual([]);

    const old = await rig({ tick: { notices_per_hour: 1, ...OWNER } });
    seedNotice(old);
    old.clock.advance(10 * MIN);
    expect(keysOf((await old.pass(fl(1))).notices)).toEqual(["C-1:blocked"]);
  });

  test("a failed owner tell is one error and is tried again", async () => {
    const failCapTell = { on: true };
    const r = await rig({ tick: { notices_per_hour: 1, ...OWNER }, failCapTell });
    seedNotice(r, "p");
    const first = await r.pass(fl(1));
    expect(first.errors.map((e) => e.stage)).toEqual(["escalate"]);
    expect(r.events("tick.notice-cap")).toEqual([]);
    failCapTell.on = false;
    expect((await r.pass(fl(1))).errors).toEqual([]);
    expect(r.events("tick.notice-cap")).toEqual([{ project: "p" }]);
    await r.pass(fl(1));
    expect(ownerArgvs(r).length).toBe(2);
  });

  test("a cap tell the pass defers is one deferral and no error, for any number of flags", async () => {
    const deferCapTell = { on: true };
    const r = await rig({ tick: { notices_per_hour: 1, ...OWNER }, deferCapTell });
    seedNotice(r, "p");
    const first = await r.pass(...[1, 2, 3, 4, 5, 6, 7, 8].map(fl));
    expect(first.errors).toEqual([]);
    expect(r.events("tick.deferral").map((e) => e.stage)).toEqual(["escalate"]);
    expect(r.events("tick.notice-cap")).toEqual([]);
    deferCapTell.on = false;
    expect((await r.pass(fl(1))).errors).toEqual([]);
    expect(r.events("tick.notice-cap")).toEqual([{ project: "p" }]);
  });

  test("a failed cap event write is one error; the line is sent again", async () => {
    const failCapEvent = { on: true };
    const r = await rig({ tick: { notices_per_hour: 1, ...OWNER }, failCapEvent });
    seedNotice(r, "p");
    const first = await r.pass(fl(1));
    expect(first.errors.map((e) => e.stage)).toEqual(["escalate"]);
    expect(r.events("tick.notice-cap")).toEqual([]);
    failCapEvent.on = false;
    expect((await r.pass(fl(1))).errors).toEqual([]);
    expect(ownerArgvs(r).length).toBe(2);
    await r.pass(fl(1));
    expect(ownerArgvs(r).length).toBe(2);
    expect(r.events("tick.notice-cap")).toEqual([{ project: "p" }]);
  });
});

describe("tick escalation: a long owner notice", () => {
  const HEAD = "devd tick: p has idle work: ";
  /** A flag whose formatted notice (with the `devd tick: ` prefix) has `n` units. */
  const long = (n: number): FlagWritten => {
    const body = "word ".repeat(400).slice(0, n - HEAD.length - 1);
    return { card: "A-1", key: `idle:p:${n}`, text: `p has idle work: ${body}x` };
  };
  const only = (level: string) => ({ tick: { escalate_to: [level], escalate_after_ticks: 1 } });

  for (const n of [390, 391]) {
    test(`a formatted owner notice of ${n} units is sent and stored unchanged`, async () => {
      const r = await rig(only("owner"));
      const f = long(n);
      const out = await r.pass(f);
      expect(out.errors).toEqual([]);
      expect(out.notices.map((e) => e.text)).toEqual([`devd tick: ${f.text}`]);
      expect(out.messages).toEqual([["owner", "owner", `devd tick: ${f.text}`]]);
    });
  }

  for (const n of [392, 1700]) {
    test(`a formatted owner notice of ${n} units is cut so the push rules take it`, async () => {
      const r = await rig(only("owner"));
      const out = await r.pass(long(n));
      expect(out.errors).toEqual([]);
      const text = String(out.notices[0]?.text);
      expect(out.notices).toHaveLength(1);
      expect(text).toHaveLength(391);
      expect(text.startsWith(HEAD)).toBe(true);
      expect(text.endsWith(" ... (cut)")).toBe(true);
      expect(text.slice(0, 381)).toBe(`devd tick: ${long(n).text}`.slice(0, 381));
      // The real push rules took it with the tick tag (400 units); the store keeps the text.
      expect(out.messages).toEqual([["owner", "owner", text]]);
    });
  }

  for (const level of ["tl", "em"]) {
    test(`a 1,700-unit notice to the ${level} is sent unchanged`, async () => {
      const r = await rig(only(level));
      const f = long(1700);
      const out = await r.pass(f);
      expect(out.errors).toEqual([]);
      const steps = level === "em" ? emSteps("p", f.card) : "";
      expect(out.notices.map((e) => e.text)).toEqual([`devd tick: ${f.text}${steps}`]);
    });
  }
});
