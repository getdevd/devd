/** Each slot of a machine owns one clone per repo, made on demand; admission is a free slot. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { type SessionRow, Store } from "../../../src/core/store.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { placeEngineer } from "../../../src/sessions/place.ts";
import { namedMachineFault, type SpawnDeps, spawnSession } from "../../../src/sessions/spawn.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { fakeWorker, startedReply } from "../../helpers/fake-worker.ts";
import { TEST_VERSION } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };
const slot = (n: number, key = "p1") => `/home/u/devd-repos/slot-${n}/${key}`;
const reachable = new Set(["w1"]);

function engineer(clone: string, n: number): SessionRow {
  return {
    session_id: `s${n}`,
    name: `eng:A-${n}`,
    role: "engineer",
    card_id: `A-${n}`,
    project: "p1",
    machine: "w1",
    runtime: "r",
    handle: "h",
    cwd: `${clone}/.devd/worktrees/A-${n}`,
    clone_root: clone,
    status: "running",
    state: "running",
    substate: "active",
    seq: 1,
    started_at: n,
    resumed_at: null,
    final_usage_at: null,
    exit_reason: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
    blocks_in_row: 0,
    idle_since: null,
    auto_resumes: 0,
    nudges_in_attempt: 0,
    stopping_since: null,
    unreachable_error: null,
    power_state: null,
    last_activity_at: null,
    liveness: null,
    unreachable_since: null,
    unreachable_from: null,
  };
}

const place = (machines: Parameters<typeof placeEngineer>[0]["machines"], running: SessionRow[]) =>
  placeEngineer({ machines, project: "p1", running, reachable });

test("a machine with a free slot and no listed clone is a candidate", () => {
  expect(place({ w1: { slots: 2, ssh } }, [])).toEqual({
    ok: true,
    value: { machine: "w1", repoPath: slot(0) },
  });
});

test("two Engineers of one repo get two different slot clones", () => {
  const machines = { w1: { slots: 2, ssh } };
  const second = place(machines, [engineer(slot(0), 1)]);
  expect(second).toEqual({ ok: true, value: { machine: "w1", repoPath: slot(1) } });
});

test("a machine never runs more Engineers than its slots", () => {
  const machines = { w1: { slots: 2, ssh } };
  const full = place(machines, [engineer(slot(0), 1), engineer(slot(1), 2)]);
  expect(full.ok).toBe(false);
  const listed = { w1: { slots: 1, ssh, repos: { p1: ["/c1", "/c2", "/c3"] } } };
  expect(place(listed, [engineer("/c1", 1)]).ok).toBe(false);
});

test("a stopped Engineer's slot clone is reused by the next one in that slot", () => {
  const machines = { w1: { slots: 2, ssh } };
  expect(place(machines, [engineer(slot(1), 2)])).toEqual({
    ok: true,
    value: { machine: "w1", repoPath: slot(0) },
  });
  expect(place(machines, [])).toEqual({ ok: true, value: { machine: "w1", repoPath: slot(0) } });
});

test("a machine with fewer listed clones than slots makes the clones it lacks", () => {
  const machines = { w1: { slots: 2, ssh, repos: { p1: ["/c1"] } } };
  expect(place(machines, [engineer("/c1", 1)])).toEqual({
    ok: true,
    value: { machine: "w1", repoPath: slot(1) },
  });
});

test("an Engineer of another repo holds its slot, so a new one takes the other slot", () => {
  const machines = { w1: { slots: 2, ssh } };
  const other = { ...engineer(slot(0, "q"), 1), repo_key: "q" };
  expect(place(machines, [other])).toEqual({
    ok: true,
    value: { machine: "w1", repoPath: slot(1) },
  });
});

test("a machine with listed clones keeps them", () => {
  const machines = { w1: { slots: 2, ssh, repos: { p1: ["/c1", "/c2"] } } };
  expect(place(machines, [])).toEqual({ ok: true, value: { machine: "w1", repoPath: "/c1" } });
});

function harness(makeClone: (path: string) => string | null) {
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const made: string[] = [];
  const transport: Transport = {
    async exec(_m, argv) {
      if (argv.join(" ") === "devd --version") return ran(0, TEST_VERSION);
      if (argv[0] === "sh") return ran(0, "/srv/u");
      return err({ kind: "invalid-request", detail: "unexpected" });
    },
  };
  const starts = ["A-9", "A-8", "A-7"].map(
    (name) => (req: { attempt: string }) =>
      startedReply({ session_id: req.attempt, name: `eng:${name}` }),
  );
  const worker = fakeWorker(starts);
  const runner = new StubRunner();
  runner.start = async () => err({ kind: "start-failed", detail: "no local start expected" });
  const deps: SpawnDeps = {
    store,
    runner,
    clock,
    logger: new MemoryLogger(clock),
    lockDir: tempDir(),
    rolesDir: tempDir(),
    maxEngineers: 4,
    machines: { hq: { slots: 4, engineers: false }, w1: { slots: 2, ssh } },
    transport,
    version: TEST_VERSION,
    worker,
    workerClone: async (req) => {
      const bad = makeClone(req.path);
      if (bad !== null) return err(bad);
      made.push(req.path);
      return ok(undefined);
    },
  };
  const spawn = (card: string) =>
    spawnSession(
      {
        target: { role: "engineer", card: LinearId.parse(card) },
        prompt: undefined,
        cwd: tempDir(),
        env: {},
        repo: "/hq/repo",
        project: "p1",
      },
      deps,
    );
  return { spawn, made, store, worker };
}

test("the spawn makes the slot's clone in the worker's own home before the Engineer starts", async () => {
  const { spawn, made, worker } = harness(() => null);
  expect((await spawn("A-9")).ok).toBe(true);
  expect(made).toEqual(["/srv/u/devd-repos/slot-0/p1"]);
  expect(worker.starts).toHaveLength(1);
});

test("a failed clone refuses the spawn and leaves no session row", async () => {
  const { spawn, store, worker } = harness(() => "git clone exited 128");
  const res = await spawn("A-9");
  expect(res.ok).toBe(false);
  expect(JSON.stringify(res)).toContain("git clone exited 128");
  expect(store.runningSessions()).toEqual([]);
  expect(worker.starts).toHaveLength(0);
});

test("a named machine and a card of several repos need no listed clone", () => {
  const machines = { w1: { slots: 2, ssh } };
  const repos = [
    { key: "p", path: "/r/p" },
    { key: "q", path: "/r/q" },
  ];
  expect(namedMachineFault({ machine: "w1", project: "p", repos }, machines)).toBeNull();
});

test("a machine woken for the spawn gets its clone in the home it prints after the wake", async () => {
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.setMachinePower({ machine: "w1", state: "stopped", changed_at: 1, idle_polls: 0 });
  let awake = false;
  const transport: Transport = {
    async exec(_m, argv) {
      if (!awake) return err({ kind: "invalid-request", detail: "down" });
      if (argv.join(" ") === "devd --version") return ran(0, TEST_VERSION);
      return argv[0] === "sh" ? ran(0, "/srv/u") : err({ kind: "invalid-request", detail: "?" });
    },
  };
  const made: string[] = [];
  const runner = new StubRunner();
  runner.start = async () => err({ kind: "start-failed", detail: "no local start expected" });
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
      w1: {
        slots: 2,
        ssh,
        provider: { kind: "gce", project: "x", zone: "z", instance: "i", account: "a" },
      },
    },
    transport,
    version: TEST_VERSION,
    worker: fakeWorker([(req) => startedReply({ session_id: req.attempt, name: "eng:A-9" })]),
    ensure: async () => {
      awake = true;
      return ok(undefined);
    },
    workerClone: async (req) => {
      made.push(req.path);
      return ok(undefined);
    },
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
  expect(res.ok).toBe(true);
  expect(made).toEqual(["/srv/u/devd-repos/slot-0/p1"]);
});
