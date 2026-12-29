import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { type LifecycleDeps, resumeSession } from "../../../src/sessions/lifecycle.ts";
import type { SessionError, SessionRef, SessionStatus } from "../../../src/sessions/runner.ts";
import {
  describeSpawnError,
  placementOf,
  type SpawnDeps,
  type SpawnRequest,
  spawnSession,
  withCardHost,
} from "../../../src/sessions/spawn.ts";
import { criterionRecord } from "../../helpers/criteria.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeTransport, ran } from "../../helpers/fake-transport.ts";
import { fakeWorker, startedReply } from "../../helpers/fake-worker.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };
const NO_ANSWER = new Set<string>();

function engineer(n: number, machine = "hq"): NewSession {
  return {
    session_id: `00000000-0000-4000-8000-00000000000${n}`,
    name: `eng:A-${n}`,
    role: "engineer",
    card_id: `A-${n}`,
    project: "p1",
    machine,
    runtime: "claude",
    handle: `devd-session-${n}`,
    cwd: `/w/A-${n}`,
    status: "running",
    started_at: 7_000,
  };
}

const refusalOf = (res: ReturnType<typeof placementOf>) => (res.ok ? null : res.error);

function setup(machines: Config["machines"], running: NewSession[]) {
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  for (const row of running) store.insertSession(row);
  const deps = { store, machines, worker: undefined };
  const req = { project: "p1" };
  return { deps, req };
}

describe("placementOf", () => {
  test("a full HQ without machines is hq-full, with the detail placeEngineer gave", () => {
    const { deps, req } = setup(
      undefined,
      [1, 2, 3, 4].map((n) => engineer(n)),
    );
    expect(refusalOf(placementOf(req, deps, NO_ANSWER))).toEqual({
      code: "hq-full",
      cause: "spawn.hq-full",
      remedy: { kind: "none" },
      detail:
        "4 Engineer sessions already run on hq (eng:A-1, eng:A-2, eng:A-3, eng:A-4); the limit is 4",
      valid: "a free Engineer slot on hq",
      next: "wait for an Engineer to end, run devd stop <session> on an idle one, or list machines in the config",
    });
  });

  test("listed machines with none reachable is no-free-machine", () => {
    const { deps, req } = setup({ a: { slots: 2, ssh, repos: { p1: ["/c1"] } } }, []);
    expect(refusalOf(placementOf(req, deps, NO_ANSWER))).toEqual({
      code: "no-free-machine",
      cause: "spawn.no-free-machine",
      remedy: { kind: "none" },
      detail: "no machine has a free slot for p1 (not reachable: a)",
      valid: "a reachable machine with a free slot for the project",
      next: "wait for a slot, run devd stop <session> on an idle Engineer, or fix the unreachable machines named in the detail",
    });
  });

  test("a free slot on a machine other than HQ needs a worker client", () => {
    const { deps, req } = setup({ a: { slots: 2, ssh, repos: { p1: ["/c1"] } } }, []);
    const refusal = refusalOf(placementOf(req, deps, new Set(["a"])));
    expect(refusal).toEqual({
      code: "no-worker-client",
      cause: "spawn.no-worker-client",
      remedy: { kind: "none" },
      detail: "placed on a, but no worker client is set",
      valid: "a placement on hq",
      next: "free a slot on hq with devd stop <session>, then run devd spawn again",
    });
    if (refusal === null) throw new Error("no refusal");
    expect(describeSpawnError({ kind: "limit", refusal })).toBe(
      "refused no-worker-client: placed on a, but no worker client is set. Valid: a placement on hq. Next: free a slot on hq with devd stop <session>, then run devd spawn again",
    );
  });

  test("a free slot on a machine other than HQ is a placement when a worker client is set", () => {
    const { deps, req } = setup({ a: { slots: 2, ssh, repos: { p1: ["/c1"] } } }, []);
    const worker = fakeWorker([]);
    expect(placementOf(req, { ...deps, worker }, new Set(["a"]))).toEqual({
      ok: true,
      value: { machine: "a", repoPath: "/c1" },
    });
  });

  test("a free slot on HQ is a placement", () => {
    const { deps, req } = setup(undefined, [engineer(1)]);
    expect(refusalOf(placementOf(req, deps, NO_ANSWER))).toBeNull();
  });
});

const ENGINEER_A9: SpawnRequest["target"] = { role: "engineer", card: LinearId.parse("A-9") };

describe("the machine a card's criteria name", () => {
  const machines = {
    hq: { slots: 4 },
    w5: { slots: 1, ssh, repos: { p1: ["/c5"] } },
    w4: { slots: 1, ssh, repos: { p1: ["/c4"] } },
  };
  const ALL = new Set(["hq", "w5", "w4"]);
  /** The placement of a spawn of A-9, whose card names `host`, with `running` rows. */
  function place(host: string | null, running: NewSession[] = [], machine?: string) {
    const { deps } = setup(machines, running);
    const crit =
      host === null ? "[unit] Works." : `[post-deploy] Live. host: ${host}; output: ~/p.txt`;
    deps.store.saveCardText({
      card_id: LinearId.parse("A-9"),
      connection: "c",
      title: "T",
      description: `## Acceptance criteria\n\n${criterionRecord(1, crit)}\n`,
      saved_at: 1,
    });
    const base = {
      target: ENGINEER_A9,
      prompt: undefined,
      cwd: "/x",
      env: {},
      repo: "/r",
      project: "p1",
      ...(machine === undefined ? {} : { machine }),
    };
    const req = withCardHost(base, deps.store, machines);
    return placementOf(req, { ...deps, worker: fakeWorker([]) }, ALL);
  }
  const machineOf = (res: ReturnType<typeof placementOf>) => (res.ok ? res.value.machine : null);

  test("a card whose only named host is a worker is placed on that worker", () => {
    expect(machineOf(place("w4"))).toBe("w4");
  });

  test("with that worker full the spawn is refused, and no other machine takes it", () => {
    const res = place("w4", [engineer(1, "w4")]);
    expect(machineOf(res)).toBeNull();
    expect(res.ok ? null : res.error.code).toBe("no-free-machine");
  });

  test("hq, local or no host place as today, on the first free machine", () => {
    for (const host of ["hq", "local", null]) expect(machineOf(place(host))).toBe("w5");
  });

  test("an existing worktree with no machine is looked for on the card's worker", () => {
    const { deps } = setup(machines, []);
    deps.store.saveCardText({
      card_id: LinearId.parse("A-9"),
      connection: "c",
      title: "T",
      description:
        "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: w4 | output: ~/p.txt | assert: Live. host: w4; output: ~/p.txt\n",
      saved_at: 1,
    });
    const req = withCardHost(
      {
        target: ENGINEER_A9,
        prompt: undefined,
        cwd: "/x",
        env: {},
        repo: "/r",
        project: "p1",
        existingWorktree: "/c4/.devd/worktrees/A-9",
      },
      deps.store,
      machines,
    );
    expect(req.machine).toBe("w4");
  });

  test("an explicit machine wins over the card's host", () => {
    expect(machineOf(place("w4", [], "w5"))).toBe("w5");
  });
});

describe("a spawn of a card whose criterion names a worker", () => {
  test("starts the Engineer on that worker, not on the first listed one", async () => {
    const clock = new FakeClock(5_000);
    const opened = Store.open(join(tempDir(), "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    store.saveCardText({
      card_id: LinearId.parse("A-9"),
      connection: "c",
      title: "T",
      description:
        "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: w4 | output: ~/p.txt | assert: Live. host: w4; output: ~/p.txt\n",
      saved_at: 1,
    });
    const runner = new StubRunner();
    runner.start = async () => err({ kind: "start-failed", detail: "no local start expected" });
    const version = (machine: string) => ({
      machine,
      argv: ["devd", "--version"],
      result: ran(0, TEST_VERSION),
    });
    const deps: SpawnDeps = {
      store,
      runner,
      clock,
      logger: new MemoryLogger(clock),
      lockDir: tempDir(),
      rolesDir: tempDir(),
      maxEngineers: 4,
      machines: {
        hq: { slots: 4, engineers: false },
        w5: { slots: 2, ssh, repos: { p1: ["/c5"] } },
        w4: { slots: 2, ssh, repos: { p1: ["/c4"] } },
      },
      transport: fakeTransport([version("w5"), version("w4")]),
      version: TEST_VERSION,
      worker: fakeWorker([(req) => startedReply({ session_id: req.attempt })]),
    };
    const res = await spawnSession(
      {
        target: { role: "engineer", card: LinearId.parse("A-9") },
        prompt: undefined,
        cwd: tempDir(),
        env: {},
        repo: "/hq/repo",
        project: "p1",
      },
      deps,
    );
    expect(errorText(res)).toBe("");
    expect(store.runningSessions().find((r) => r.card_id === "A-9")?.machine).toBe("w4");
  });
});

/** A clock whose sleep moves time and also yields a turn, so a lock waiter lets the holder run. */
class YieldingClock extends FakeClock {
  sleeps = 0;

  override async sleep(ms: number): Promise<void> {
    this.sleeps++;
    this.advance(ms);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

const CAP_REFUSAL = "engineer cap 3 reached";

describe("devd spawn engineer with the total cap reached", () => {
  test("exits 1 with the cap refusal and starts no session", async () => {
    const home = tempDir("devd-cap-");
    mkdirSync(join(home, ".devd"));
    const states = {
      ready: "Todo",
      in_progress: "In Progress",
      in_review: "In Review",
      done: "Done",
    };
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        maxEngineers: 3,
        connections: {
          one: { kind: "linear", workspace: "w", team: "A", api_key_env: "KEY_ONE", states },
        },
        projects: { P: { repo: home, connection: "one" } },
      }),
    );
    const clock = new FakeClock(5_000);
    const opened = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    for (const n of [1, 2, 3]) opened.value.insertSession(engineer(n));
    opened.value.close();
    const tracker = new FakeTracker([
      { id: "s-todo", name: "Todo" },
      { id: "s-progress", name: "In Progress" },
      { id: "s-review", name: "In Review" },
      { id: "s-done", name: "Done" },
    ]);
    tracker.put(
      "A-9",
      "Todo",
      "C",
      "## Goal\n\nG\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: It works.\n",
    );
    const runner = new StubRunner();
    let started = 0;
    runner.start = async () => {
      started++;
      return err<SessionError>({ kind: "start-failed", detail: "must not start" });
    };
    // The seeded rows have no live process; report them as running so none is reaped.
    runner.status = async () => ok<SessionStatus>("running");
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, KEY_ONE: "k1" },
      cwd: home,
      out: () => {},
      err: (t) => {
        errText += t;
      },
      which: whichAll,
      probe: fakeProbe(),
      version: TEST_VERSION,
      preflightFailures: async () => [],
      tracker: fakeFactory({ one: tracker }).factory,
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: () => async () => err("git is not used"),
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => "",
    };
    const code = await main(["spawn", "engineer", "--card", "A-9", "--project", "P"], deps);
    expect(code).toBe(1);
    expect(errText).toContain(CAP_REFUSAL);
    expect(started).toBe(0);
  });
});

/** A promise and the function that settles it, for a hold the test controls. */
function gate() {
  let open!: () => void;
  let isOpen = false;
  const opened = new Promise<void>((resolve) => {
    open = () => {
      isOpen = true;
      resolve();
    };
  });
  return { opened, open, isOpen: () => isOpen };
}

const TL_ID = "00000000-0000-4000-8000-0000000000f1";
const tlRow: NewSession = {
  session_id: TL_ID,
  name: "tl:p1",
  role: "tl",
  card_id: null,
  project: "p1",
  machine: "hq",
  runtime: "claude",
  handle: "devd-session-tl",
  cwd: "/w/tl",
  status: "running",
  started_at: 7_000,
};

/**
 * Two requests race for the last slot under `maxEngineers: 3`. A running TL row on hq makes
 * every request call the runner's `status` inside admission, before its capacity check. The
 * test holds the first such call; the second request must then not reach its capacity check
 * (a read of the running rows) until the first has recorded its Engineer row.
 */
function raceRig(maxEngineers = 3) {
  const store = (() => {
    const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    return opened.value;
  })();
  store.insertSession(tlRow);
  store.insertSession(engineer(1, "w1"));
  store.insertSession(engineer(2, "w1"));
  const held = gate();
  const reached = gate();
  let holdFirst = true;
  let checksWhileHeld = 0;
  let holding = false;
  const runner = new StubRunner();
  runner.status = async (_ref: SessionRef): Promise<Result<SessionStatus, SessionError>> => {
    if (holdFirst) {
      holdFirst = false;
      holding = true;
      reached.open();
      await held.opened;
      holding = false;
    }
    return ok("running");
  };
  runner.start = async () => err({ kind: "start-failed", detail: "no local start expected" });
  const read = store.runningSessions.bind(store);
  store.runningSessions = () => {
    if (holding) checksWhileHeld++;
    return read();
  };
  const clock = new YieldingClock(5_000);
  const base = {
    store,
    runner,
    clock,
    logger: new MemoryLogger(clock),
    lockDir: tempDir(),
    rolesDir: tempDir(),
    maxEngineers,
  };
  const worker = fakeWorker([(req) => startedReply({ session_id: req.attempt })]);
  const spawnDeps: SpawnDeps = {
    ...base,
    machines: {
      hq: { slots: 4, engineers: false },
      w1: { slots: 4, ssh, repos: { p1: ["/r/1", "/r/2", "/r/3", "/r/4"] } },
    },
    transport: fakeTransport([
      { machine: "w1", argv: ["devd", "--version"], result: ran(0, TEST_VERSION) },
    ]),
    version: TEST_VERSION,
    worker,
  };
  const lifeDeps: LifecycleDeps = base;
  const spawn = (n: number) =>
    spawnSession(
      {
        target: { role: "engineer", card: LinearId.parse(`A-${n}`) },
        prompt: undefined,
        cwd: tempDir(),
        env: {},
        repo: "/hq/repo",
        project: "p1",
      },
      spawnDeps,
    );
  return {
    clock,
    store,
    runner,
    worker,
    held,
    reached,
    spawnDeps,
    lifeDeps,
    spawn,
    checks: () => checksWhileHeld,
  };
}

/** Lets the second request run as far as the lock lets it. */
async function reachedHold(r: { reached: ReturnType<typeof gate> }) {
  for (let turn = 0; !r.reached.isOpen(); turn++) {
    if (turn > 1_000) throw new Error("the first request never reached the hold");
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function settle(clock: YieldingClock) {
  for (let turn = 0; clock.sleeps < 5; turn++) {
    if (turn > 1_000) throw new Error("the second request never waited on the lock");
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

const errorText = (res: Result<unknown, unknown>): string =>
  res.ok ? "" : JSON.stringify(res.error);

const limitDetail = (res: Awaited<ReturnType<typeof spawnSession>>) =>
  !res.ok && res.error.kind === "limit" ? res.error.refusal.detail : null;

describe("the total cap is admitted under the sessions lock", () => {
  test("two spawns with one slot left start one session and refuse the other", async () => {
    const r = raceRig();
    const started: Promise<unknown>[] = [];
    try {
      const first = r.spawn(8);
      started.push(first);
      await reachedHold(r);
      const second = r.spawn(9);
      started.push(second);
      await settle(r.clock);
      // The second request waits on the lock: it has not read the running rows to check capacity.
      expect(r.checks()).toBe(0);
      r.held.open();
      const results = await Promise.all([first, second]);
      expect(results.filter((x) => x.ok)).toHaveLength(1);
      expect(limitDetail(results[1]) ?? "").toContain(CAP_REFUSAL);
      expect(r.worker.starts).toHaveLength(1);
      expect(r.store.listSessions().filter((x) => x.role === "engineer")).toHaveLength(3);
    } finally {
      r.held.open();
      await Promise.allSettled(started);
      r.store.close();
    }
  });

  test("a spawn and a resume of a gone Engineer with one slot left start one session", async () => {
    const r = raceRig();
    const started: Promise<unknown>[] = [];
    try {
      r.store.insertSession({ ...engineer(5, "hq"), cwd: tempDir(), status: "gone" });
      const first = r.spawn(8);
      started.push(first);
      await reachedHold(r);
      const second = resumeSession({ session: "eng:A-5", message: undefined, env: {} }, r.lifeDeps);
      started.push(second);
      await settle(r.clock);
      expect(r.checks()).toBe(0);
      r.held.open();
      const [spawned, resumed] = await Promise.all([first, second]);
      expect(spawned.ok).toBe(true);
      expect(resumed.ok).toBe(false);
      expect(errorText(resumed)).toContain(CAP_REFUSAL);
      expect(r.runner.resumes).toEqual([]);
      expect(r.worker.starts).toHaveLength(1);
    } finally {
      r.held.open();
      await Promise.allSettled(started);
      r.store.close();
    }
  });
});

describe("resuming a gone Engineer under the total cap", () => {
  test("starts nothing while the cap is reached, and one session once a slot frees", async () => {
    const r = raceRig();
    r.held.open();
    for (const n of [3]) r.store.insertSession(engineer(n, "w1"));
    r.store.insertSession({ ...engineer(5, "hq"), cwd: tempDir(), status: "gone" });
    const resume = () =>
      resumeSession({ session: "eng:A-5", message: undefined, env: {} }, r.lifeDeps);
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await resume();
      expect(res.ok).toBe(false);
      expect(errorText(res)).toContain(CAP_REFUSAL);
    }
    expect(r.runner.resumes).toEqual([]);
    r.store.recordSessionExit(engineer(3, "w1").session_id, null);
    const freed = await resume();
    expect(freed.ok).toBe(true);
    expect(r.runner.resumes).toHaveLength(1);
  });
});
