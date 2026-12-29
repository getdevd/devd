/** The tick starts one spec-passed Engineer per project per pass and stops after two failed launches. */
import { describe, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionError, SessionRef, SessionRunner } from "../../../src/sessions/runner.ts";
import { TickCallError, TickCalls } from "../../../src/tick/calls.ts";
import {
  fillSlots,
  type NotStartedInput,
  type NotStartedReason,
  type SlotCtx,
} from "../../../src/tick/finish.ts";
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
const LIMIT = { exitCode: 1, stdout: "", stderr: "devd spawn: refused hq-full: no room\n" };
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

describe("auto launch", () => {
  test("a project at its own cap is skipped and another project still starts", async () => {
    const w = world({ projectCap: 3 });
    for (const n of [1, 2, 3]) w.session(`X-${n}`, "p");
    w.ready("p", "A-1", "PASS");
    w.ready("q", "B-1", "PASS");
    await w.pass("p");
    await w.pass("q");
    expect(w.spawned).toEqual(["B-1"]);
  });

  test("a project-cap refusal from spawn is a capacity refusal, not a failed launch", async () => {
    const w = world();
    w.ready("p", "A-1", "PASS");
    w.answers.push({
      exitCode: 1,
      stdout: "",
      stderr:
        "devd spawn: refused: project cap 3 reached for p (3 Engineers run); nothing was created\n",
    });
    await w.pass("p");
    expect(w.spawned).toEqual(["A-1"]);
    expect(w.stops()).toHaveLength(0);
    expect(w.told).toEqual([]);
  });

  test("a project below its own cap starts", async () => {
    const w = world({ projectCap: 3 });
    for (const n of [1, 2]) w.session(`X-${n}`, "p");
    w.ready("p", "A-1", "PASS");
    await w.pass("p");
    expect(w.spawned).toEqual(["A-1"]);
  });

  test("a spawn the pass budget refused is a deferral: no error, no failure tell, no failed launch", async () => {
    const w = world();
    w.ready("p", "A-1", "PASS");
    w.answers.push("defer");
    await w.pass();
    expect(w.spawned).toEqual(["A-1"]);
    expect(w.events("tick.error")).toHaveLength(0);
    expect(w.events("tick.deferral")).toHaveLength(1);
    expect(w.told).toEqual([]);
    expect(w.events("tick.launch")).toHaveLength(0);
    expect(w.stops()).toHaveLength(0);
  });

  test("one pass starts an Engineer for each free slot, in card order", async () => {
    const w = world({ room: 2 });
    for (const c of ["A-1", "A-2", "A-3"]) w.ready("p", c, "PASS");
    await w.pass();
    expect(w.spawned).toEqual(["A-1", "A-2"]);
  });

  test("a card with a FAIL or no spec review is skipped, the card with no review is commented, and the next one starts", async () => {
    const w = world();
    w.ready("p", "A-1", "FAIL");
    w.ready("p", "A-2");
    w.ready("p", "A-3", "PASS");
    await w.pass();
    expect(w.spawned).toEqual(["A-3"]);
    expect(w.comments()).toEqual([
      { id: "A-1", body: "not started: no spec PASS; run the spec review on the card body" },
      { id: "A-2", body: "not started: no spec PASS; run the spec review on the card body" },
    ]);
    expect(w.told).toEqual(["devd tick: started eng:A-3 on a worker; no reply needed"]);
  });

  test("only the latest spec review round counts", async () => {
    const w = world();
    w.ready("p", "A-1", "PASS", "FAIL");
    w.ready("p", "A-2", "FAIL", "PASS");
    await w.pass();
    expect(w.spawned).toEqual(["A-2"]);
  });

  test("a launch tells the TL one line naming the machine; a limit refusal tells nothing", async () => {
    const w = world({ rows: true });
    w.ready("p", "A-1", "PASS");
    await w.pass();
    expect(w.told).toEqual(["devd tick: started eng:A-1 on w1; no reply needed"]);
    w.ready("p", "A-2", "PASS");
    w.answers.push(LIMIT);
    await w.pass();
    expect(w.spawned).toEqual(["A-1", "A-2"]);
    expect(w.told).toHaveLength(1);
  });

  test("a card with an Engineer row, a pass without room and an off switch start nothing", async () => {
    const had = world();
    had.ready("p", "A-1", "PASS");
    had.session("A-1", "p");
    await had.pass();
    expect(had.spawned).toEqual([]);

    const full = world({ room: 1 });
    full.ready("p", "A-1", "PASS");
    full.session("R-1", "p");
    await full.pass();
    expect(full.spawned).toEqual([]);

    const off = world({ autoSpawn: false });
    off.ready("p", "A-1", "PASS");
    await off.pass();
    expect(off.spawned).toEqual([]);
  });
});

describe("fillSlots and the box count", () => {
  test("a confirmed spawn adds one to the box count of its worker for the rest of the pass", async () => {
    const w = world({ rows: true, box: { n: 0, cap: 2 } });
    w.ready("p", "A-1", "PASS");
    await w.pass();
    expect(w.spawned).toEqual(["A-1"]);
    expect(w.boxCounts?.get("w1")).toEqual({ n: 1, cap: 2 });
  });
});

describe("fillSlots and the owner focus", () => {
  const child = (w: ReturnType<typeof world>, parent?: string) =>
    w.fakes.c.put("A-1", "Todo", "child", "", parent === undefined ? {} : { parent });

  test("a child of the focus epic starts and the winner and reason are recorded", async () => {
    const w = world({ focusEpic: "A-50" });
    w.ready("p", "A-1", "PASS");
    child(w, "A-50");
    await w.pass();
    expect(w.spawned).toEqual(["A-1"]);
    expect(w.events("tick.pick").map((e) => e.data)).toMatchObject([
      { card: "A-1", outcome: "start", role_action: "start" },
    ]);
  });

  test("a card that leaves the focus before the claim starts no worker", async () => {
    const w = world({ focusEpic: "A-50" });
    w.ready("p", "A-1", "PASS");
    child(w, "A-50");
    w.probe(true, () => child(w));
    await w.pass();
    expect(w.spawned).toEqual([]);
    expect(w.events("tick.pick").map((e) => e.data)).toMatchObject([
      { card: "A-1", outcome: "left-focus" },
    ]);
  });
});

describe("fillSlots decides with notStartedReason", () => {
  test("a reason of slots for a clear card starts nothing", async () => {
    const w = world();
    w.ready("p", "A-1", "PASS");
    await w.pass("p", () => "slots");
    expect(w.spawned).toEqual([]);
  });

  test("no reason starts a card with an Engineer, no spec PASS or no room", async () => {
    const had = world();
    had.ready("p", "A-1", "PASS");
    had.act("A-1");
    await had.pass("p", () => undefined);
    expect(had.spawned).toEqual(["A-1"]);

    const noSpec = world();
    noSpec.ready("p", "A-1", "FAIL");
    await noSpec.pass("p", () => undefined);
    expect(noSpec.spawned).toEqual(["A-1"]);

    const full = world({ room: 0 });
    full.ready("p", "A-1", "PASS");
    await full.pass("p", () => undefined);
    expect(full.spawned).toEqual(["A-1"]);
  });

  test("it passes the real inputs for each card, and the real function starts a clear card", async () => {
    const mod = await import("../../../src/tick/finish.ts");
    const notStartedReason = mod.notStartedReason;
    expect(notStartedReason).toBeDefined();
    const seen: NotStartedInput[] = [];
    const record = (input: NotStartedInput) => {
      seen.push(input);
      return undefined;
    };
    const w = world();
    w.ready("p", "A-1", "PASS");
    w.act("A-1");
    w.ready("p", "A-2", "FAIL");
    w.ready("p", "A-3", "PASS");
    await w.pass("p", (i) => {
      seen.push(i);
      return notStartedReason(i) === undefined ? undefined : "engineer";
    });
    const base = { blocked: false, held: false, parked: false, room: 9 };
    expect(seen).toEqual([
      { ...base, hasEngineer: true, specPassed: true },
      { ...base, hasEngineer: false, specPassed: false },
      { ...base, hasEngineer: false, specPassed: true },
    ]);
    expect(w.spawned).toEqual(["A-3"]);

    const none = world({ room: 0 });
    none.ready("p", "B-1", "PASS");
    seen.length = 0;
    await none.pass("p", record);
    expect(seen).toEqual([
      { hasEngineer: false, specPassed: true, room: 0, blocked: false, held: false, parked: false },
    ]);

    const clear = world();
    clear.ready("p", "C-1", "PASS");
    await clear.pass();
    expect(clear.spawned).toEqual(["C-1"]);
  });
});

describe("fillSlots records why a ready card is not started", () => {
  const notStarted = (w: ReturnType<typeof world>) =>
    w
      .events("tick.not-started")
      .map((e) => `${String(e.data.project)}/${String(e.data.card)}/${String(e.data.reason)}`);
  const three = (w: ReturnType<typeof world>) => {
    w.ready("p", "A-1", "PASS");
    w.act("A-1");
    w.ready("p", "A-2", "FAIL");
    w.ready("p", "A-3", "PASS");
  };

  test("with room 0 every card gets one slots event and none starts", async () => {
    const w = world({ room: 0 });
    three(w);
    await w.pass();
    expect(w.spawned).toEqual([]);
    expect(notStarted(w)).toEqual(["p/A-1/slots", "p/A-2/slots", "p/A-3/slots"]);
  });

  test("with room 1 the Engineer and review cards get an event and the clear card starts", async () => {
    const w = world({ room: 1 });
    three(w);
    await w.pass();
    expect(w.spawned).toEqual(["A-3"]);
    expect(notStarted(w)).toEqual(["p/A-1/engineer", "p/A-2/review"]);
  });

  test("a repeat pass writes nothing and a changed reason writes one event for that card", async () => {
    const w = world();
    w.ready("p", "A-1", "PASS");
    w.ready("p", "A-2", "FAIL");
    const seq =
      (second: NotStartedReason) =>
      (i: NotStartedInput): NotStartedReason =>
        i.specPassed ? "engineer" : second;
    await w.pass("p", seq("review"));
    await w.pass("p", seq("review"));
    expect(notStarted(w)).toEqual(["p/A-1/engineer", "p/A-2/review"]);
    await w.pass("p", seq("slots"));
    expect(notStarted(w)).toEqual(["p/A-1/engineer", "p/A-2/review", "p/A-2/slots"]);
  });

  test("no event for auto-spawn off, no connection or an ended budget; a launch stop is held", async () => {
    const off = world({ autoSpawn: false });
    three(off);
    await off.pass();
    expect(notStarted(off)).toEqual([]);

    const none = world();
    three(none);
    await none.pass("n");
    expect(notStarted(none)).toEqual([]);

    const stopped = world();
    three(stopped);
    stopped.db((store) => store.appendEvent("tick.launch-stop", { project: "p", error: "e" }));
    await stopped.pass();
    // A stopped project names its reason for every ready card.
    expect(notStarted(stopped)).toEqual(["p/A-1/held", "p/A-2/held", "p/A-3/held"]);

    const ended = world({ room: 0, budgetEnded: true });
    three(ended);
    await ended.pass();
    expect(notStarted(ended)).toEqual([]);
  });

  test("the newest event of this project and card decides, not another project's or an older one", async () => {
    const w = world({ room: 0 });
    w.ready("p", "A-1", "PASS");
    w.db((store) =>
      store.appendEvent("tick.not-started", { project: "q", card: "A-1", reason: "slots" }),
    );
    await w.pass();
    expect(notStarted(w)).toEqual(["q/A-1/slots", "p/A-1/slots"]);

    const v = world();
    v.ready("p", "A-1", "PASS");
    v.db((store) => {
      store.appendEvent("tick.not-started", { project: "p", card: "A-1", reason: "review" });
      store.appendEvent("tick.not-started", { project: "p", card: "A-1", reason: "slots" });
    });
    await v.pass("p", () => "slots");
    expect(notStarted(v)).toHaveLength(2);
    await v.pass("p", () => "review");
    expect(notStarted(v)).toHaveLength(3);
    expect(notStarted(v).at(-1)).toBe("p/A-1/review");
  });

  test("one batched lookup per pass reads the newest event of each candidate and never eventsOfKind", async () => {
    const w = world();
    w.ready("p", "A-1", "PASS");
    w.ready("p", "A-2", "PASS");
    w.db((store) => {
      for (let i = 0; i < 200; i++)
        store.appendEvent("tick.not-started", { project: "p", card: `X-${i}`, reason: "slots" });
      for (let i = 0; i < 50; i++)
        store.appendEvent("tick.not-started", {
          project: "p",
          card: "A-1",
          reason: i < 49 ? "review" : "engineer",
        });
    });
    const latest = spyOn(Store.prototype, "latestNotStarted");
    const all = spyOn(Store.prototype, "eventsOfKind");
    try {
      await w.pass("p", () => "engineer");
      expect(latest).toHaveBeenCalledTimes(1);
      expect(latest.mock.calls[0]?.[1]).toEqual(["A-1", "A-2"]);
      expect(all.mock.calls.filter((c) => c.includes("tick.not-started"))).toEqual([]);
    } finally {
      latest.mockRestore();
      all.mockRestore();
    }
    // The newest event of A-1 is `engineer`, so only A-2 got a new event.
    expect(notStarted(w).slice(250)).toEqual(["p/A-2/engineer"]);
    const rows = w.db((store) => store.latestNotStarted("p", ["A-1", "X-3", "A-9"]));
    expect([...rows.keys()].sort()).toEqual(["A-1", "X-3"]);
    expect(rows.get("A-1")?.reason).toBe("engineer");
  });

  test("with no room a stop by the test seam still records the cards after it as slots", async () => {
    const w = world({ room: 0 });
    for (const c of ["A-1", "A-2", "A-3"]) w.ready("p", c, "PASS");
    await w.pass("p", () => "slots");
    expect(w.spawned).toEqual([]);
    expect(notStarted(w)).toEqual(["p/A-1/slots", "p/A-2/slots", "p/A-3/slots"]);
    const open = world();
    for (const c of ["A-1", "A-2"]) open.ready("p", c, "PASS");
    await open.pass("p", () => "slots");
    expect(notStarted(open)).toEqual(["p/A-1/slots"]);
  });
});

describe("fresh strict TL admission", () => {
  test("invalid newest identity and unavailable probes fail closed before spawn", async () => {
    const cases: Partial<Parameters<Store["insertSession"]>[0]>[] = [
      { name: "tl:other" },
      { role: "engineer" },
      { project: "other" },
      { status: "unreachable" },
      { status: "gone" },
      { machine: "unknown-worker" },
      { secret_hash: null },
    ];
    for (const change of cases) {
      const w = world({ tl: false });
      w.ready("p", "A-1", "PASS");
      w.db((store) =>
        store.insertSession({
          session_id: "invalid-tl",
          name: "tl:p",
          role: "tl",
          card_id: null,
          project: "p",
          machine: "hq",
          runtime: "claude",
          handle: "invalid-tl",
          cwd: "/unused",
          status: "running",
          started_at: START,
          secret_hash: "a".repeat(64),
          ...change,
        }),
      );
      await w.pass();
      expect(w.spawned).toEqual([]);
      expect(w.probes).toEqual([]);
      expect(w.events("tick.act")).toEqual([]);
      expect(w.db((store) => store.listSessions().filter((row) => row.card_id === "A-1"))).toEqual(
        [],
      );
    }
  });
  test("an unsupported runner capability never falls back to status", async () => {
    const w = world();
    w.ready("p", "A-1", "PASS");
    delete w.runner.probeLive;
    await w.pass();
    expect(w.spawned).toEqual([]);
    expect(w.probes).toEqual([]);
  });
  test("the five-second deadline aborts the probe and discards its late positive", async () => {
    const w = world();
    w.ready("p", "A-1", "PASS");
    let cancelled = false;
    w.runner.probeLive = async (_ref, opts) => {
      expect(opts.timeoutMs).toBe(5_000);
      const late = new Promise<ReturnType<typeof ok<boolean>>>((resolve) => {
        opts.signal?.addEventListener(
          "abort",
          () => {
            cancelled = true;
            resolve(ok(true));
          },
          { once: true },
        );
      });
      w.clock.advance(5_001);
      return late;
    };
    await w.pass();
    expect(cancelled).toBe(true);
    expect(w.spawned).toEqual([]);
    expect(w.events("tick.act")).toEqual([]);
  });
  test("waiting-in-hook is eligible only with a fresh positive probe", async () => {
    const w = world();
    w.ready("p", "A-1", "PASS");
    w.db((s) => s.setSessionLive("tl-p", "waiting-in-hook"));
    await w.pass();
    expect(w.spawned).toEqual(["A-1"]);
    expect(w.probes).toEqual(["tl:p"]);
  });
  test("a stop being recorded blocks a probe and a late positive", async () => {
    for (const during of [false, true]) {
      const w = world();
      w.ready("p", "A-1", "PASS");
      const stop = () => w.db((s) => s.markStopping("tl-p", () => true));
      if (during) w.probe(true, stop);
      else stop();
      await w.pass();
      expect(w.spawned).toEqual([]);
    }
  });

  test("missing TL and newest gone TL never use an older live row", async () => {
    const absent = world({ tl: false });
    absent.ready("p", "A-1", "PASS");
    await absent.pass();
    expect(absent.spawned).toEqual([]);
    expect(absent.probes).toEqual([]);
    const w = world();
    w.ready("p", "A-1", "PASS");
    w.db((s) =>
      s.insertSession({
        session_id: "new-gone",
        name: "tl:p",
        role: "tl",
        card_id: null,
        project: "p",
        machine: "hq",
        runtime: "claude",
        handle: "new-gone",
        cwd: "/unused",
        status: "gone",
        started_at: START + 1,
      }),
    );
    await w.pass();
    expect(w.spawned).toEqual([]);
    expect(w.probes).toEqual([]);
  });
  test("late positive after the probe deadline is discarded", async () => {
    const w = world();
    w.ready("p", "A-1", "PASS");
    w.probe(true, () => w.clock.advance(5_001));
    await w.pass();
    expect(w.spawned).toEqual([]);
  });

  test("a negative probe starts nothing; a later fresh positive starts", async () => {
    const w = world();
    w.ready("p", "A-1", "PASS");
    w.probe(false);
    await w.pass();
    expect(w.spawned).toEqual([]);
    w.probe(true);
    await w.pass();
    expect(w.spawned).toEqual(["A-1"]);
    expect(w.probes).toEqual(["tl:p", "tl:p"]);
  });
  test("another project progresses after a negative probe", async () => {
    const w = world();
    w.ready("p", "A-1", "PASS");
    w.ready("q", "B-1", "PASS");
    w.probe(false);
    await w.pass("p");
    w.probe(true);
    await w.pass("q");
    expect(w.spawned).toEqual(["B-1"]);
  });
  test("a replacement while probing cannot authorize a spawn", async () => {
    const w = world();
    w.ready("p", "A-1", "PASS");
    w.probe(true, () => w.db((s) => s.recordSessionExit("tl-p", "stop")));
    await w.pass();
    expect(w.spawned).toEqual([]);
  });
  test("a fresh probe precedes a second candidate after card refusal", async () => {
    const w = world();
    w.ready("p", "A-1", "PASS");
    w.ready("p", "A-2", "PASS");
    w.answers.push({ exitCode: 1, stdout: "", stderr: "devd spawn: refused: card A-1 not ready" });
    w.probe(true, () => {
      if (w.probes.length === 2) w.probe(false);
    });
    await w.pass();
    expect(w.spawned).toEqual(["A-1"]);
    expect(w.probes).toEqual(["tl:p", "tl:p"]);
  });
});

/** The failures of cards: each is the open blocker of its card, and no message. */
const reported = (w: { db: <T>(f: (s: Store) => T) => T }): string[] =>
  w.db((s) => s.listBlockers().map((b) => b.detail));

describe("a refusal for an unchanged cause", () => {
  const NO_FIT = {
    exitCode: 1,
    stdout: "",
    stderr: "devd spawn: refused no-fit: no machine has repo p\n",
  };
  const MIN = 60_000;

  test("backs off with longer waits, opens one blocker, clears on a start and opens one for a recurrence", async () => {
    const w = world();
    w.ready("p", "A-1", "PASS");
    const attemptsAfter = async (waitMin: number): Promise<number> => {
      w.clock.advance(waitMin * MIN);
      await w.pass();
      return w.spawned.length;
    };
    // Six refusals, each after its own backoff: 1, 2, 4, 8, 16 minutes between checks.
    w.answers.push(...Array(6).fill(NO_FIT));
    await w.pass();
    expect(w.spawned).toHaveLength(1);
    // A pass inside the backoff makes no attempt.
    w.clock.advance(MIN / 2);
    await w.pass();
    expect(w.spawned).toHaveLength(1);
    w.clock.advance(MIN / 2);
    let n = 1;
    for (const wait of [1, 2, 4, 8, 16]) {
      await w.pass();
      expect(w.spawned).toHaveLength(++n);
      // One minute short of the next wait: nothing is tried.
      expect(await attemptsAfter(wait * 2 - 1)).toBe(n);
      w.clock.advance(MIN);
    }
    const checks = w.events("tick.cause-check").map((e) => e.at);
    const gaps = checks.slice(1).map((t, i) => t - (checks[i] ?? 0));
    expect(gaps).toEqual([...gaps].sort((a, b) => a - b));
    expect(new Set(gaps).size).toBe(gaps.length);
    expect(reported(w).filter((t) => t.includes("no-fit"))).toHaveLength(1);
    // Every attempt has a ledger row.
    expect(w.events("tick.start-attempt")).toHaveLength(w.spawned.length);
    // The cause is fixed inside the backoff: the very next pass starts the card and clears it.
    w.db((store) => store.recordMachineCheck("w1", "ocr", true));
    w.answers.push(OK);
    await w.pass();
    expect(w.events("tick.start-attempt").at(-1)?.data.ok).toBe(true);
    expect(w.events("tick.cause-clear")).toHaveLength(1);
    // A refusal after the clear opens a new episode: one fresh report.
    w.ready("p", "A-2", "PASS");
    w.answers.push(NO_FIT, NO_FIT);
    await w.pass();
    w.clock.advance(2 * MIN);
    await w.pass();
    expect(reported(w).filter((t) => t.includes("A-2") && t.includes("no-fit"))).toHaveLength(1);
  });

  test("a no-free-machine refusal is reported once per episode and backs off", async () => {
    const w = world();
    w.ready("p", "A-1", "PASS");
    w.answers.push(
      ...Array(3).fill({
        exitCode: 1,
        stdout: "",
        stderr: "devd spawn: refused no-free-machine: worker w1 is disabled\n",
      }),
    );
    await w.pass();
    await w.pass();
    expect(w.spawned).toHaveLength(1);
    w.clock.advance(MIN);
    await w.pass();
    expect(w.spawned).toHaveLength(2);
    expect(reported(w).filter((t) => t.includes("no-free-machine"))).toHaveLength(1);
    expect(w.events("tick.start-attempt")).toHaveLength(2);
  });

  describe("a card that names a machine that takes no Engineers", () => {
    const worker = { slots: 2, ssh: { host: "h", user: "u", key: "/k" } };
    const machines: Config["machines"] = {
      hq: { slots: 4, engineers: true },
      w1: { ...worker, engineers: false, repos: { p: ["/w1/p"] } },
      w2: { ...worker, engineers: true, repos: { p: ["/w2/p"] } },
      w3: { ...worker, engineers: true },
    };
    const BAD = {
      exitCode: 1,
      stdout: "",
      stderr: "devd spawn: refused no-fit: w1: takes no Engineers\n",
    };

    test("the blocker names once the bad host and of the hosts to name instead", async () => {
      const w = world({ machines });
      w.ready("p", "A-1", "PASS");
      w.answers.push(BAD);
      await w.pass();
      await w.pass();
      expect(w.spawned).toHaveLength(1);
      const told = reported(w).filter((t) => t.includes("no-fit"));
      expect(told).toHaveLength(1);
      expect(told[0]).toContain("A-1");
      expect(told[0]).toContain("w1: takes no Engineers");
      expect(told[0]).toContain("change the host to one of: hq, w2");
    });

    test("a send that is down changes nothing: the blocker opens once, with no new spawn", async () => {
      const w = world({ machines });
      w.ready("p", "A-1", "PASS");
      w.answers.push(BAD);
      w.sends(false);
      await w.pass();
      expect(reported(w)).toHaveLength(1);
      w.sends(true);
      await w.pass();
      await w.pass();
      expect(w.told).toEqual([]);
      expect(w.spawned).toHaveLength(1);
      expect(reported(w).filter((t) => t.includes("no-fit"))).toHaveLength(1);
    });
  });
});

describe("a no-free-machine refusal that is only capacity", () => {
  const refusal = (detail: string) => ({
    exitCode: 1,
    stdout: "",
    stderr: `devd spawn: refused no-free-machine: ${detail}. Valid: a reachable machine with a free slot for the project. Next: wait for a slot\n`,
  });
  const MIN = 60_000;
  const FULL = "w2: full (eng:A-7, eng:A-8); w5: full (eng:A-9)";

  async function waits(detail: string) {
    const w = world();
    w.ready("p", "A-1", "PASS");
    w.answers.push(refusal(detail), refusal(detail));
    await w.pass();
    return w;
  }

  test("full machines record tick.skip with the text, no blocker, no tell", async () => {
    const w = await waits(FULL);
    expect(w.events("tick.skip").map((e) => e.data.reason)).toEqual([
      expect.stringContaining(FULL),
    ]);
    expect(reported(w)).toEqual([]);
    expect(w.told).toEqual([]);
  });

  test("load text alone, and a mix of full and load, wait the same way", async () => {
    for (const detail of [
      "w2: load 13.85 above 8 cores",
      "w2: full (eng:A-7); w5: load 9.1 above 8 cores",
      `no machine has a free slot for p [${FULL}]`,
    ]) {
      const w = await waits(detail);
      expect(w.events("tick.skip")).toHaveLength(1);
      expect(reported(w)).toEqual([]);
      expect(w.told).toEqual([]);
    }
  });

  test("a config cause among full machines still opens the blocker", async () => {
    const w = await waits("w4: no configured clone; w5: full (eng:A-9)");
    expect(reported(w).filter((t) => t.includes("no-free-machine"))).toHaveLength(1);
  });

  test("an unreachable machine still opens the blocker", async () => {
    const w = await waits(
      "no machine has a free slot for p (not reachable: w2) [w1: full (eng:A-7)]",
    );
    expect(reported(w).filter((t) => t.includes("no-free-machine"))).toHaveLength(1);
  });

  test("the same refusal on the next pass adds no blocker and no tell", async () => {
    const w = await waits(FULL);
    w.clock.advance(MIN * 40);
    await w.pass();
    expect(reported(w)).toEqual([]);
    expect(w.told).toEqual([]);
  });
});
