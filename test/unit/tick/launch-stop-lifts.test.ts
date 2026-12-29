/** A launch stop ends by itself ten minutes after it was stored. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionError, SessionRef, SessionRunner } from "../../../src/sessions/runner.ts";
import { TickCallError, TickCalls } from "../../../src/tick/calls.ts";
import { fillSlots, type SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const conn = (env: string): NonNullable<Config["connections"]>[string] => ({
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: env,
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
});
const OK = { exitCode: 0, stdout: "", stderr: "" };
type Answer = typeof OK | "throw" | "defer";

/**
 * One pass per `pass()` call. Each pass reopens the database and builds a new context, as a
 * fresh `devd tick` does, so the failure count and the stop come from the store alone.
 */
function world(
  o: {
    autoSpawn?: boolean;
    tl?: boolean;
    room?: number;
    rows?: boolean;
    budgetEnded?: boolean;
    box?: { n: number; cap: number };
    focusEpic?: string;
    projectCap?: number;
    machines?: Config["machines"];
  } = {},
) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const config: Config = {
    linear: { key_file: keyFile },
    connections: { c: conn("K"), d: conn("K2") },
    projects: {
      p: {
        repo: "/r/p",
        connection: "c",
        ...(o.focusEpic === undefined ? {} : { focus_epic: o.focusEpic }),
        ...(o.projectCap === undefined ? {} : { max_engineers: o.projectCap }),
      },
      q: { repo: "/r/q", connection: "d" },
      n: { repo: "/r/n" },
    },
    ...(o.autoSpawn === false ? {} : { tick: { auto_spawn: true } }),
    machines: o.machines ?? {
      hq: { slots: 4 },
      w1: {
        slots: o.room ?? 9,
        ssh: { host: "h", user: "u", key: "/k" },
        repos: { p: ["/w1/p"], q: ["/w1/q"] },
      },
    },
  };
  const clock = new FakeClock(START);
  const dbPath = join(dir, "devd.db");
  const openStore = (): Store => {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    return opened.value;
  };
  const db = <T>(body: (s: Store) => T): T => {
    const store = openStore();
    try {
      return body(store);
    } finally {
      store.close();
    }
  };
  const fresh = async (
    project: string,
    reasonOf?: Parameters<typeof fillSlots>[2],
  ): Promise<void> => {
    const store = openStore();
    try {
      await fillSlots(contextOf(store), project, reasonOf);
    } finally {
      store.close();
    }
  };
  const fakes = { c: new FakeTracker(STATES), d: new FakeTracker(STATES) };
  const { factory } = fakeFactory(fakes);
  const told: string[] = [];
  const spawned: string[] = [];
  const answers: Answer[] = [];
  const runner: SessionRunner = new StubRunner();
  const probes: string[] = [];
  let positive = true;
  let tellOk = true;
  let onProbe: (() => void) | undefined;
  runner.probeLive = async (ref?: SessionRef) => {
    probes.push(ref?.name ?? "missing");
    onProbe?.();
    return positive ? ok(true) : err<SessionError>({ kind: "status-failed", detail: "not live" });
  };
  db((store) => {
    for (const project of o.tl === false ? [] : ["p", "q", "n"])
      store.insertSession({
        session_id: `tl-${project}`,
        name: `tl:${project}`,
        role: "tl",
        card_id: null,
        project,
        machine: "hq",
        runtime: "claude",
        handle: `tl-${project}`,
        cwd: "/unused",
        status: "running",
        started_at: START,
        secret_hash: "a".repeat(64),
      });
  });
  const insert = (store: Store, card: string, project: string) =>
    store.insertSession({
      session_id: `00000000-0000-4000-8000-${String(store.listSessions().length + 1).padStart(12, "0")}`,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project,
      machine: "w1",
      runtime: "fake",
      handle: "h",
      cwd: "/w1",
      status: "running",
      started_at: clock.now(),
    });
  /** The box counts one tick pass keeps, shared by every pass of this world. */
  const boxCounts = o.box === undefined ? undefined : new Map([["w1", o.box]]);
  const contextOf = (store: Store): SlotCtx => ({
    ...(boxCounts === undefined ? {} : { boxCounts }),
    config,
    env: { HOME: dir, K: "key", K2: "key2" },
    tracker: factory,
    store,
    life: { clock, runner },
    ...(o.budgetEnded === true ? { calls: new TickCalls(clock, { budgetMs: 0 }) } : {}),
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: newTally(),
    seams: {
      spawn: async (argv: readonly string[]) => {
        const card = String(argv[3]);
        spawned.push(card);
        const answer = answers.shift() ?? OK;
        if (answer === "throw") throw new Error("spawn crashed");
        if (answer === "defer") throw new TickCallError("spawn: the pass budget has ended", true);
        if (answer.exitCode === 0 && o.rows === true) insert(store, card, String(argv[5]));
        return answer;
      },
    },
    tell: async (argv: readonly string[]) => {
      if (!tellOk) return { exitCode: 1, stdout: "", stderr: "send failed" };
      told.push(String(argv[2]));
      return OK;
    },
  });
  /** A ready card; `reviews` are the verdicts of its spec review rounds, in order. */
  const ready = (project: "p" | "q", card: string, ...reviews: ("PASS" | "FAIL")[]) => {
    fakes[project === "p" ? "c" : "d"].put(card, "Todo", `card ${card}`);
    db((store) => {
      reviews.forEach((verdict, i) => {
        store.addSpecReview({
          card_id: card,
          round: i + 1,
          verdict,
          reply: "",
          draft_sha256: "0".repeat(64),
          draft: null,
        });
        seedSpecState(store, card, verdict);
      });
    });
  };
  return {
    fakes,
    boxCounts,
    runner,
    probes,
    probe: (value: boolean, action?: () => void) => {
      positive = value;
      onProbe = action;
    },
    ready,
    sends: (value: boolean) => {
      tellOk = value;
    },
    told,
    spawned,
    answers,
    clock,
    act: (card: string) =>
      db((store) => store.appendEvent("tick.act", { action: "spawn", key: `spawn:${card}`, card })),
    session: (card: string, project: string) => db((store) => insert(store, card, project)),
    comments: () => [...fakes.c.comments, ...fakes.d.comments],
    pass: (project = "p", reasonOf?: Parameters<typeof fillSlots>[2]) => fresh(project, reasonOf),
    events: (kind: string) => db((store) => store.eventsOfKind(kind)),
    db,
    stops: () => db((store) => store.eventsOfKind("tick.launch-stop")),
  };
}

const MIN = 60_000;

describe("a launch stop that lifts by itself", () => {
  test("a stop holds for 10 minutes, then a start is tried and a good start goes on", async () => {
    const w = world({ rows: true });
    for (const c of ["A-1", "A-2", "A-3"]) w.ready("p", c, "PASS");
    w.answers.push("throw", "throw");
    await w.pass();
    await w.pass();
    expect(w.stops()).toHaveLength(1);
    const stoppedAt = START;
    expect(w.told.filter((t) => t.includes("auto-launch stopped"))).toHaveLength(1);
    const tried = w.spawned.length;
    w.clock.advance(9 * MIN);
    await w.pass();
    expect(w.spawned).toHaveLength(tried);
    w.clock.advance(MIN);
    expect(w.clock.now() - stoppedAt).toBe(10 * MIN);
    await w.pass();
    // The first start works; the next ready card starts in the same pass.
    expect(w.spawned.slice(tried)).toEqual(["A-1", "A-2", "A-3"]);
    expect(w.stops()).toHaveLength(1);
  });

  test("two more failures store a new stop and tell nothing again", async () => {
    const w = world();
    for (const c of ["A-1", "A-2", "A-3"]) w.ready("p", c, "PASS");
    w.answers.push("throw", "throw");
    await w.pass();
    await w.pass();
    expect(w.stops()).toHaveLength(1);
    w.clock.advance(10 * MIN);
    w.answers.push("throw", "throw");
    await w.pass();
    await w.pass();
    expect(w.stops()).toHaveLength(2);
    expect(w.told.filter((t) => t.includes("auto-launch stopped"))).toHaveLength(1);
    w.clock.advance(9 * MIN);
    const n = w.spawned.length;
    await w.pass();
    expect(w.spawned).toHaveLength(n);
  });
});
