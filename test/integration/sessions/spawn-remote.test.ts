import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { VERSION } from "../../../src/core/version.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import type { Transport, TransportError } from "../../../src/remote/transport.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import { stopSession } from "../../../src/sessions/lifecycle.ts";
import { placeEngineer } from "../../../src/sessions/place.ts";
import {
  describeSpawnError,
  reconcileRemoteStart,
  remoteStartLock,
  type SpawnDeps,
  type SpawnRequest,
  spawnSession,
} from "../../../src/sessions/spawn.ts";
import { mainCheckout } from "../../../src/sessions/worktree.ts";
import { removeWorktree } from "../../../src/sessions/worktrees.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { fakeTransport, ran, sequencedTransport } from "../../helpers/fake-transport.ts";
import {
  badReply,
  configuredWorker,
  failedReply,
  fakeWorker,
  noAnswer,
  notRun,
  routedTransport,
  type StartAnswer,
  startedReply,
} from "../../helpers/fake-worker.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { cacheLaunchCard } from "../../helpers/launch-card.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "../../helpers/preflight.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { setup } from "../../helpers/worker-setup.ts";

// The hq test and the CLI tests run real git children, each killed at its 60 s deadline.
setDefaultTimeout(4 * 12 * 60_000 + 30_000);

const ID = "11111111-1111-4111-8111-111111111111";
const SSH = { host: "vm-1", user: "dev", key: "/home/u/.ssh/id_ed25519" };
const CARD = LinearId.parse("MOX-9");
const BRIEF = "Card MOX-9: Greet the user\n\nSay hello.";
const CARD_TEXT = { connection: "one", title: "Greet the user", description: "Say hello." };

const GCE: ProviderConfig = {
  kind: "gce",
  project: "p",
  zone: "z",
  instance: "i",
  account: "x",
};
const machineA = { slots: 1, ssh: SSH, repos: { p1: ["/r/a"] } };
const unreachable = () => err<TransportError>({ kind: "unreachable", detail: "no route" });

function openStore(clock: SupervisedClock): Store {
  const res = Store.open(join(tempDir(), "devd.db"), clock);
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

/** A spawn of the card on a machine list, with a fake worker, a fake local runner and no git. */
function rig(opts: {
  machines: SpawnDeps["machines"];
  answers: readonly StartAnswer[];
  transport?: Transport;
  ensure?: SpawnDeps["ensure"];
  /** Replaces the fake worker, to run the real client over a fake transport. */
  client?: SpawnDeps["worker"];
  onStart?: (store: Store, lockDir: string, clock: SupervisedClock) => void | Promise<void>;
}) {
  const clock = new SupervisedClock(0);
  const store = openStore(clock);
  const lockDir = tempDir();
  const runner = new FakeSessionRunner(async () => {
    throw new Error("no devd call is expected");
  });
  const execCalls: string[] = [];
  const worker = fakeWorker(opts.answers, () => opts.onStart?.(store, lockDir, clock));
  const transport =
    opts.transport ??
    fakeTransport([{ machine: "a", argv: ["devd", "--version"], result: ran(0, VERSION) }]);
  const deps: SpawnDeps = {
    store,
    runner,
    clock,
    logger: new MemoryLogger(clock),
    lockDir,
    rolesDir: tempDir(),
    exec: async (r) => {
      execCalls.push(`${r.cmd} ${(r.args ?? []).join(" ")}`);
      return err({ kind: "spawn-failed", executable: r.cmd, detail: "no process in this test" });
    },
    machines: opts.machines,
    transport,
    worker: opts.client ?? worker,
    ensure: opts.ensure,
  };
  let briefs = 0;
  const request = (over: Partial<SpawnRequest> = {}, card = CARD): SpawnRequest => ({
    target: { role: "engineer", card },
    prompt: undefined,
    makeBrief: async () => {
      briefs += 1;
      store.saveCardText({
        card_id: card,
        ...CARD_TEXT,
        saved_at: clock.now(),
      });
      return BRIEF;
    },
    cwd: "/hq/repo",
    env: {},
    sessionId: ID,
    repo: "/hq/repo",
    project: "p1",
    ...over,
  });
  const spawn = (over: Partial<SpawnRequest> = {}, card = CARD) =>
    spawnSession(request(over, card), deps);
  return { clock, store, lockDir, runner, execCalls, worker, deps, spawn, briefs: () => briefs };
}

const eventsOf = (store: Store, kind: string) => store.eventsOfKind(kind);

function textOf(res: Result<unknown, Parameters<typeof describeSpawnError>[0]>): string {
  if (res.ok) throw new Error("expected a refusal");
  return describeSpawnError(res.error);
}

describe("remote spawn: a card of several repositories", () => {
  const both = { slots: 1, ssh: SSH, repos: { a: ["/r/a"], b: ["/r/b"] } };
  const onlyA = { slots: 1, ssh: SSH, repos: { a: ["/r/a"] } };
  const over = {
    repoKey: "a",
    repos: [
      { key: "a", path: "/hq/a" },
      { key: "b", path: "/hq/b" },
    ],
  };
  const worktrees = [
    { repo_key: "a", path: "/r/a/.devd/worktrees/MOX-9", branch: "devd/MOX-9" },
    { repo_key: "b", path: "/r/b/.devd/worktrees/MOX-9", branch: "devd/MOX-9" },
  ];

  test("the request names every repo at the worker's paths; HQ records each worktree", async () => {
    const r = rig({ machines: { a: both }, answers: [startedReply({ worktrees })] });
    const res = await r.spawn(over);
    expect(res.ok).toBe(true);
    expect(r.worker.starts[0]?.req.repos).toEqual([
      { key: "a", path: "/r/a" },
      { key: "b", path: "/r/b" },
    ]);
    expect(r.store.cardRepos("MOX-9")).toEqual(["a", "b"]);
    expect(
      r.store.worktreesOf("MOX-9", "a").map((w) => [w.repo_key, w.path, w.clone_root]),
    ).toEqual([
      ["a", "/r/a/.devd/worktrees/MOX-9", "/r/a"],
      ["b", "/r/b/.devd/worktrees/MOX-9", "/r/b"],
    ]);
  });

  test("a membership refused after a verdict ends the spawn with after-verdict and stores no worktree", async () => {
    const r = rig({ machines: { a: both }, answers: [startedReply({ worktrees })] });
    r.store.setCardRepos("MOX-9", [
      { repo_key: "b", clone_root: "/r/b" },
      { repo_key: "a", clone_root: "/r/a" },
    ]);
    r.store.recordReviewVerdict({
      card_id: "MOX-9",
      base_commit: "b".repeat(40),
      head_tree: "c".repeat(40),
      verdict: "FAIL",
      findings: "[]",
      round: 1,
    });
    const res = await r.spawn(over);
    expect(res.ok).toBe(false);
    expect(res.ok ? "" : describeSpawnError(res.error)).toContain("after-verdict");
    expect(r.worker.starts).toEqual([]);
    expect(r.store.worktreesOf("MOX-9", "a")).toEqual([]);
    expect(r.store.cardRepos("MOX-9")).toEqual(["b", "a"]);
  });

  test("a machine with no clone of the second repo is never chosen", async () => {
    const fits = { ...both, repos: { a: ["/r2/a"], b: ["/r2/b"] } };
    const r = rig({
      machines: { a: onlyA, b: fits },
      answers: [startedReply({ worktrees })],
      transport: fakeTransport([
        { machine: "b", argv: ["devd", "--version"], result: ran(0, VERSION) },
      ]),
    });
    expect((await r.spawn(over)).ok).toBe(true);
    expect(r.worker.starts.map((s) => s.alias)).toEqual(["b"]);
  });

  test("a machine with no listed clone of the second repo gets one made for its slot", async () => {
    const r = rig({ machines: { a: onlyA }, answers: [startedReply({ worktrees })] });
    const res = await r.spawn({ ...over, noHq: true });
    expect(res.ok).toBe(true);
    expect(r.worker.starts).toHaveLength(1);
  });
});

describe("remote spawn: start", () => {
  test("an Engineer starts on the machine that holds its card's worktree, with one free slot", async () => {
    const two = {
      a: { slots: 2, ssh: SSH, repos: { p1: ["/r/a", "/r/a2"] } },
      b: { slots: 2, ssh: SSH, repos: { p1: ["/r/b"] } },
    };
    const r = rig({
      machines: two,
      answers: [startedReply()],
      transport: fakeTransport([
        { machine: "a", argv: ["devd", "--version"], result: ran(0, VERSION) },
        { machine: "b", argv: ["devd", "--version"], result: ran(0, VERSION) },
      ]),
    });
    r.store.insertSession({
      session_id: "other",
      name: "eng:MOX-1",
      role: "engineer",
      card_id: "MOX-1",
      project: "p1",
      machine: "a",
      runtime: "remote",
      handle: "h0",
      cwd: "/r/a/.devd/worktrees/MOX-1",
      status: "running",
      started_at: 0,
    });
    r.store.recordWorktree({
      card_id: "MOX-9",
      machine: "a",
      path: "/r/a2/.devd/worktrees/MOX-9",
      branch: "devd/MOX-9",
      created_at: 0,
    });
    expect((await r.spawn()).ok).toBe(true);
    expect(r.store.listSessions().find((s) => s.session_id === ID)?.machine).toBe("a");
  });
  test("a started reply records the session, worktree and card under the machine", async () => {
    const r = rig({ machines: { a: machineA }, answers: [startedReply()] });
    const res = await r.spawn();
    expect<unknown>(res).toEqual({ ok: true, value: { address: "a/eng:MOX-9", sessionId: ID } });
    const rows = r.store.listSessions();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      session_id: ID,
      name: "eng:MOX-9",
      role: "engineer",
      card_id: "MOX-9",
      project: "p1",
      machine: "a",
      runtime: "remote",
      handle: "h1",
      cwd: "/r/a/.devd/worktrees/MOX-9",
      status: "running",
    });
    expect(r.store.listWorktrees()).toEqual([
      {
        card_id: "MOX-9",
        machine: "a",
        path: "/r/a/.devd/worktrees/MOX-9",
        branch: "devd/MOX-9",
        created_at: r.clock.now(),
      },
    ]);
    expect(r.store.getCard(CardId.parse("MOX-9"))).toMatchObject({ repo: "/hq/repo" });
    expect(r.worker.starts).toHaveLength(1);
    expect(r.worker.starts[0]?.alias).toBe("a");
    expect<unknown>(r.worker.starts[0]?.req).toEqual({
      attempt: ID,
      card: "MOX-9",
      project: "p1",
      repo_path: "/r/a",
      brief: BRIEF,
      card_text: CARD_TEXT,
      // The start also carries the machine needs, so the worker can check them.
      machine_needs: expect.any(Array),
    });
    expect(StartRequest.safeParse(r.worker.starts[0]?.req).success).toBe(true);
    expect(r.runner.specs).toHaveLength(0);
    expect(r.execCalls).toEqual([]);
    expect(r.briefs()).toBe(1);
    expect(eventsOf(r.store, "spawn.unconfirmed")).toEqual([]);
  });

  test("a started reply at another path replaces the machine's older row and names it", async () => {
    const r = rig({ machines: { a: machineA }, answers: [startedReply()] });
    r.store.recordWorktree({
      card_id: "MOX-9",
      machine: "a",
      path: "/r/a2/.devd/worktrees/MOX-9",
      branch: "devd/MOX-9",
      created_at: 0,
    });
    expect((await r.spawn()).ok).toBe(true);
    expect(r.store.listWorktrees()).toEqual([
      {
        card_id: "MOX-9",
        machine: "a",
        path: "/r/a/.devd/worktrees/MOX-9",
        branch: "devd/MOX-9",
        created_at: r.clock.now(),
      },
    ]);
    expect(eventsOf(r.store, "worktree.replaced").map((e) => e.data)).toEqual([
      {
        card: "MOX-9",
        machine: "a",
        repo_key: "",
        old_path: "/r/a2/.devd/worktrees/MOX-9",
        path: "/r/a/.devd/worktrees/MOX-9",
      },
    ]);
  });

  test("a random attempt id is the row's id when the caller gave none", async () => {
    const r = rig({ machines: { a: machineA }, answers: [startedReply()] });
    await r.spawn({ sessionId: undefined });
    const row = r.store.listSessions()[0];
    expect(row?.session_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.worker.starts[0]?.req.attempt).toBe(row?.session_id ?? "");
  });

  test("the row is reserved before the call and the lock is not held across it", async () => {
    const seen: string[] = [];
    const r = rig({
      machines: { a: machineA },
      answers: [startedReply()],
      onStart: async (store, lockDir, clock) => {
        const row = store.getSession(ID);
        seen.push(`${row?.machine} ${row?.handle} ${row?.cwd} ${row?.status}`);
        mkdirSync(lockDir, { recursive: true });
        // Awaited inside the call: a lock held across the call would time out here.
        // hygiene-allow real-deadline: the lock is free, so this limit never passes.
        const lock = await acquireLock(join(lockDir, "spawn.lock"), { timeoutMs: 1000 }, { clock });
        seen.push(`lock ${lock.ok}`);
        if (lock.ok) lock.value.release();
        const placed = placeEngineer({
          machines: { a: machineA },
          project: "p1",
          running: store.runningSessions(),
          reachable: new Set(["a"]),
        });
        seen.push(`place ${placed.ok}`);
      },
    });
    await r.spawn();
    expect(seen).toContain("a pending /r/a running");
    expect(seen).toContain("place false");
    expect(seen).toContain("lock true");
  });

  test("the attempt lock covers the remote start and is released after its receipt", async () => {
    const r = rig({
      machines: { a: machineA },
      answers: [startedReply()],
      onStart: async (_store, lockDir, clock) => {
        const competing = await remoteStartLock({ lockDir, clock }, ID);
        expect(competing.ok).toBe(false);
        if (competing.ok) competing.value.release();
      },
    });
    expect((await r.spawn()).ok).toBe(true);
    const lock = await remoteStartLock(r.deps, ID);
    expect(lock.ok).toBe(true);
    if (lock.ok) lock.value.release();
  });

  test("a stop cannot report success while the remote launcher owns a pending reservation", async () => {
    let stopWhilePending: (() => Promise<void>) | undefined;
    const r = rig({
      machines: { a: machineA },
      answers: [startedReply()],
      onStart: async () => {
        await stopWhilePending?.();
      },
    });
    stopWhilePending = async () => {
      const { store, runner, clock, lockDir, rolesDir } = r.deps;
      const stopped = await stopSession(ID, { store, runner, clock, lockDir, rolesDir });
      expect(stopped.ok).toBe(false);
      expect(r.store.getSession(ID)?.handle).toBe("pending");
    };
    expect((await r.spawn()).ok).toBe(true);
    expect(r.store.getSession(ID)?.handle).toBe("h1");
  });

  test("a failed reply deletes the row and creates nothing", async () => {
    const r = rig({ machines: { a: machineA }, answers: [failedReply("no room")] });
    const res = await r.spawn();
    expect(textOf(res)).toContain("no room");
    expect(r.worker.starts).toHaveLength(1);
    expect(r.store.listSessions()).toEqual([]);
    expect(r.store.listWorktrees()).toEqual([]);
    expect(r.store.getCard(CardId.parse("MOX-9"))).toBeNull();
    expect(eventsOf(r.store, "spawn.unconfirmed")).toEqual([]);
  });

  test("exit 127 from the shell deletes the row at once, with no event and no retry", async () => {
    const stderr = "bash: devd: command not found\n";
    const exec = sequencedTransport([ran(127, "", stderr)]);
    const r = rig({
      machines: { a: machineA },
      answers: [],
      client: workerClient(exec),
    });
    const res = await r.spawn();
    expect(textOf(res)).toContain(
      "devd worker start did not run on a (exit 127): bash: devd: command not found",
    );
    // The spawn reads the worker load with one `live` call first.
    expect(exec.calls.filter((call) => call.argv[2] !== "live")).toHaveLength(1);
    expect(r.clock.now()).toBe(0);
    expect(r.store.listSessions()).toEqual([]);
    expect(eventsOf(r.store, "spawn.unconfirmed")).toEqual([]);
  });

  test("exit 1 with an empty reply stays uncertain: the row stays and the start is retried", async () => {
    const exec = sequencedTransport([ran(1, "", "boom\n")]);
    const r = rig({
      machines: { a: machineA },
      answers: [],
      client: workerClient(exec),
    });
    const res = await r.spawn();
    expect(textOf(res)).toContain("could not confirm");
    expect(exec.calls.map((call) => call.argv[2]).filter((verb) => verb !== "live")).toEqual([
      "start",
      "start-receipt",
      "start",
      "start-receipt",
      "start",
      "start-receipt",
    ]);
    expect(r.clock.now()).toBe(15_000);
    expect(r.store.getSession(ID)).toMatchObject({ status: "running" });
    expect(eventsOf(r.store, "spawn.unconfirmed")).toHaveLength(1);
  });

  test("a never-ran error deletes the row and says nothing was started", async () => {
    const r = rig({ machines: { a: machineA }, answers: [notRun("no route")] });
    const res = await r.spawn();
    expect(textOf(res)).toContain("nothing was started");
    expect(textOf(res)).toContain("no route");
    expect(r.worker.starts).toHaveLength(1);
    expect(r.store.listSessions()).toEqual([]);
    expect(r.store.listWorktrees()).toEqual([]);
    expect(r.store.getCard(CardId.parse("MOX-9"))).toBeNull();
    expect(eventsOf(r.store, "spawn.unconfirmed")).toEqual([]);
  });

  test("a worker that cannot write the long brief fails the spawn and starts no Engineer", async () => {
    const w = await setup();
    writeFileSync(join(w.home, ".devd", "briefs"), "not a directory");
    const calls: string[] = [];
    const transport: Transport = {
      async exec(_machine, argv, opts) {
        calls.push(argv.join(" "));
        const res = await w.cli(argv.slice(1), opts.stdin ?? "");
        return ran(res.code, res.out, res.err);
      },
    };
    const r = rig({
      machines: { a: { slots: 1, ssh: SSH, repos: { p1: [w.repo.dir] } } },
      answers: [],
      client: workerClient(transport),
    });
    const description = `## Heading\n${"line\n".repeat(2000)}\n9. last criterion`;
    const res = await r.spawn({
      sessionId: w.request().attempt,
      makeBrief: async () => {
        r.store.saveCardText({
          card_id: CARD,
          connection: "one",
          title: "Long",
          description,
          saved_at: r.clock.now(),
        });
        return "Card MOX-9. Read it first, in full, from /hq/briefs/MOX-9.md.";
      },
    });
    expect(res.ok).toBe(false);
    expect(res.ok ? "" : textOf(res)).toContain("could not write the brief file");
    expect(calls.filter((c) => !c.includes(" live"))).toHaveLength(1);
    expect(w.fake.specs).toHaveLength(0);
    expect(r.store.listSessions()).toEqual([]);
  });
});

describe("remote spawn: uncertain outcomes", () => {
  test("three unanswered calls keep the row, back off, and try no other machine", async () => {
    const machines = { a: machineA, b: { slots: 1, ssh: SSH, repos: { p1: ["/r/b"] } } };
    const transport = fakeTransport([
      { machine: "a", argv: ["devd", "--version"], result: ran(0, VERSION) },
      { machine: "b", argv: ["devd", "--version"], result: ran(0, VERSION) },
    ]);
    const r = rig({ machines, answers: [noAnswer()], transport });
    const res = await r.spawn();
    expect(r.worker.starts).toHaveLength(3);
    expect(r.worker.starts.map((s) => s.alias)).toEqual(["a", "a", "a"]);
    expect(r.worker.starts[1]?.req).toEqual(r.worker.starts[0]?.req);
    expect(r.worker.starts[2]?.req).toEqual(r.worker.starts[0]?.req);
    expect(r.worker.starts.map((s) => s.req.attempt)).toEqual([ID, ID, ID]);
    expect(r.clock.now()).toBe(15_000);
    expect(r.store.getSession(ID)).toMatchObject({
      status: "running",
      handle: "pending",
      machine: "a",
    });
    const events = eventsOf(r.store, "spawn.unconfirmed");
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toMatchObject({ session: ID, machine: "a" });
    expect(textOf(res)).toContain("could not confirm");
    expect(textOf(res)).toContain(ID);
    expect(r.worker.calls.filter((c) => c.endsWith(" b"))).toEqual([]);
  });

  test("waits 5 s before the second call and 10 s before the third", async () => {
    const stamps: number[] = [];
    const r = rig({
      machines: { a: machineA },
      answers: [noAnswer()],
      onStart: (_s, _l, clock) => {
        stamps.push(clock.now());
      },
    });
    await r.spawn();
    expect(stamps).toEqual([0, 5000, 15_000]);
  });

  test("a lost reply recovers the exact live receipt before retrying start", async () => {
    const worker = fakeWorker([noAnswer()]);
    const r = rig({
      machines: { a: machineA },
      answers: [],
      client: {
        ...worker,
        async startReceipt(alias, request) {
          expect(alias).toBe("a");
          expect(request).toMatchObject({ attempt: ID, card: CARD, project: "p1" });
          return startedReply({ result: "already-running" });
        },
      },
    });
    expect((await r.spawn()).ok).toBe(true);
    expect(worker.starts).toHaveLength(1);
    expect(r.store.getSession(ID)?.handle).toBe("h1");
    expect(eventsOf(r.store, "spawn.unconfirmed")).toEqual([]);
  });

  test("background recovery installs an abandoned live start and its worktree", async () => {
    const r = rig({ machines: { a: machineA }, answers: [noAnswer()] });
    expect((await r.spawn()).ok).toBe(false);
    const row = r.store.getSession(ID);
    if (row === null) throw new Error("missing reservation");
    await reconcileRemoteStart(row, r.deps, async (_alias, request) => {
      expect(request).toMatchObject({ attempt: ID, retire_if_absent: true });
      return startedReply({ result: "already-running" });
    });
    expect(r.store.getSession(ID)?.handle).toBe("h1");
    expect(r.store.getWorktree(CARD, "a")?.branch).toBe("devd/MOX-9");
  });

  test("background recovery keeps an unreachable attempt and releases an exact retirement", async () => {
    const r = rig({ machines: { a: machineA }, answers: [noAnswer()] });
    expect((await r.spawn()).ok).toBe(false);
    const row = r.store.getSession(ID);
    if (row === null) throw new Error("missing reservation");
    await reconcileRemoteStart(row, r.deps, async () => noAnswer());
    expect(r.store.getSession(ID)?.status).toBe("running");
    await reconcileRemoteStart(row, r.deps, async () => ok({ result: "retired", session_id: ID }));
    expect(r.store.getSession(ID)?.status).toBe("gone");
  });

  test("no answer then started fills the row in and writes no event", async () => {
    const r = rig({ machines: { a: machineA }, answers: [noAnswer(), startedReply()] });
    const res = await r.spawn();
    expect(res.ok).toBe(true);
    expect(r.worker.starts).toHaveLength(2);
    expect(r.worker.starts[1]?.req.attempt).toBe(r.worker.starts[0]?.req.attempt ?? "");
    expect(r.clock.now()).toBe(5000);
    expect(r.store.getSession(ID)?.handle).toBe("h1");
    expect(eventsOf(r.store, "spawn.unconfirmed")).toEqual([]);
  });

  test("a bad reply then already-running is a start", async () => {
    const already = startedReply({ result: "already-running" });
    const r = rig({ machines: { a: machineA }, answers: [badReply(), already] });
    const res = await r.spawn();
    expect(res.ok).toBe(true);
    expect(r.worker.starts).toHaveLength(2);
    expect(r.clock.now()).toBe(5000);
    expect(r.store.getSession(ID)?.handle).toBe("h1");
    expect(eventsOf(r.store, "spawn.unconfirmed")).toEqual([]);
  });

  test("a thrown exception counts as uncertain", async () => {
    const r = rig({ machines: { a: machineA }, answers: ["throw", failedReply("late")] });
    const res = await r.spawn();
    expect(textOf(res)).toContain("could not confirm");
    expect(r.store.getSession(ID)).not.toBeNull();
  });

  test("a late failed reply after no answer keeps the row", async () => {
    const r = rig({
      machines: { a: machineA },
      answers: [noAnswer(), failedReply("attempt ended")],
    });
    const res = await r.spawn();
    expect(textOf(res)).toContain("could not confirm");
    expect(textOf(res)).toContain("attempt ended");
    expect(r.store.getSession(ID)).toMatchObject({ handle: "pending", status: "running" });
    expect(eventsOf(r.store, "spawn.unconfirmed")).toHaveLength(1);
  });

  test("a late never-ran error after no answer keeps the row", async () => {
    const r = rig({ machines: { a: machineA }, answers: [noAnswer(), notRun()] });
    const res = await r.spawn();
    expect(textOf(res)).toContain("could not confirm");
    expect(r.store.getSession(ID)).not.toBeNull();
    expect(eventsOf(r.store, "spawn.unconfirmed")).toHaveLength(1);
  });

  test("an unconfirmed row blocks its card and its slot, and starts nothing", async () => {
    const r = rig({ machines: { a: machineA }, answers: [noAnswer()] });
    await r.spawn();
    const calls = r.worker.starts.length;
    const same = await r.spawn({ sessionId: "22222222-2222-4222-8222-222222222222" });
    expect(textOf(same)).toContain("an Engineer already runs for card MOX-9");
    const other = await r.spawn(
      { sessionId: "33333333-3333-4333-8333-333333333333" },
      LinearId.parse("MOX-10"),
    );
    expect(textOf(other)).toContain("no machine has a free slot");
    expect(r.worker.starts).toHaveLength(calls);
  });
});

describe("remote spawn: wake", () => {
  const stopped = {
    a: {
      ...machineA,
      provider: GCE,
    },
  };

  function woken(ensureResult: Result<void, string>) {
    let up = false;
    const transport = routedTransport(() => (up ? ran(0, VERSION) : unreachable()));
    const ensureCalls: string[] = [];
    const ensure = async (alias: string) => {
      ensureCalls.push(alias);
      if (ensureResult.ok) up = true;
      return ensureResult;
    };
    const r = rig({ machines: stopped, answers: [startedReply()], transport, ensure });
    r.store.setMachinePower({ machine: "a", state: "stopped", changed_at: 0, idle_polls: 0 });
    return { r, ensureCalls };
  }

  test("a stopped machine is woken once and the spawn starts on it", async () => {
    const { r, ensureCalls } = woken(ok(undefined));
    const res = await r.spawn();
    expect(res.ok).toBe(true);
    expect(ensureCalls).toEqual(["a"]);
    expect(r.worker.starts.map((s) => s.alias)).toEqual(["a"]);
  });

  test("a spawn counts as in flight on the machine it wakes, and no longer once its row is written", async () => {
    const seen: string[][] = [];
    let intents: (machine: string) => string[] = () => [];
    let up = false;
    const transport = routedTransport(() => (up ? ran(0, VERSION) : unreachable()));
    const r = rig({
      machines: stopped,
      answers: [startedReply()],
      transport,
      ensure: async (alias) => {
        seen.push(intents(alias));
        up = true;
        return ok(undefined);
      },
    });
    intents = (machine) => r.store.activeSpawnIntents(machine);
    r.store.setMachinePower({ machine: "a", state: "stopped", changed_at: 0, idle_polls: 0 });
    const res = await r.spawn();
    expect(res.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toHaveLength(1);
    expect(r.store.activeSpawnIntents("a")).toEqual([]);
    expect(r.store.runningSessions().map((x) => x.machine)).toEqual(["a"]);
  });

  test("a refused spawn leaves no intent behind", async () => {
    const { r } = woken(err("boom"));
    await r.spawn();
    expect(r.store.activeSpawnIntents("a")).toEqual([]);
  });

  test("a wake that fails refuses the spawn and starts nothing", async () => {
    const { r, ensureCalls } = woken(err("boom"));
    const res = await r.spawn();
    expect(textOf(res)).toContain("could not start a: boom");
    expect(ensureCalls).toEqual(["a"]);
    expect(r.worker.starts).toEqual([]);
    expect(r.store.listSessions()).toEqual([]);
  });

  test("a machine that answers is not woken", async () => {
    const ensureCalls: string[] = [];
    const r = rig({
      machines: stopped,
      answers: [startedReply()],
      ensure: async (alias) => {
        ensureCalls.push(alias);
        return ok(undefined);
      },
    });
    const res = await r.spawn();
    expect(res.ok).toBe(true);
    expect(ensureCalls).toEqual([]);
  });
});

describe("remote spawn: a machine being stopped", () => {
  const withProvider = { a: { ...machineA, provider: GCE } };
  const second = { b: { slots: 1, ssh: SSH, repos: { p1: ["/r/b"] } } };

  test("a spawn that only a stopping machine fits is refused and creates nothing", async () => {
    const r = rig({ machines: withProvider, answers: [startedReply()] });
    r.store.setMachinePower({ machine: "a", state: "stopping", changed_at: 0, idle_polls: 2 });
    const res = await r.spawn();
    expect(res.ok).toBe(false);
    expect(textOf(res)).toContain("machine a is being stopped; try again in a minute");
    expect(r.worker.starts).toEqual([]);
    expect(r.store.listSessions()).toEqual([]);
    expect(r.store.listWorktrees()).toEqual([]);
    expect(r.execCalls).toEqual([]);
  });

  test("a spawn that another machine fits goes there", async () => {
    const transport = fakeTransport([
      { machine: "a", argv: ["devd", "--version"], result: ran(0, VERSION) },
      { machine: "b", argv: ["devd", "--version"], result: ran(0, VERSION) },
    ]);
    const r = rig({
      machines: { ...withProvider, ...second },
      answers: [startedReply()],
      transport,
    });
    r.store.setMachinePower({ machine: "a", state: "stopping", changed_at: 0, idle_polls: 2 });
    const res = await r.spawn();
    expect(res.ok).toBe(true);
    expect(r.worker.starts.map((s) => s.alias)).toEqual(["b"]);
  });
});

describe("remote spawn: other paths", () => {
  test("a placement on another machine with no worker client is refused", async () => {
    const r = rig({ machines: { a: machineA }, answers: [] });
    const res = await spawnSession(
      {
        target: { role: "engineer", card: CARD },
        prompt: undefined,
        cwd: "/hq/repo",
        env: {},
        repo: "/hq/repo",
        project: "p1",
      },
      { ...r.deps, worker: undefined },
    );
    expect(textOf(res)).toContain("placed on a, but no worker client is set");
    expect(r.store.listSessions()).toEqual([]);
  });

  test.each([undefined, "acmeco"])(
    "hq local start preserves the session worktree (repository %s)",
    async (repoKey) => {
      const repo = await GitRepo.create({ "README.md": "one\n" }, tempDir());
      writeRepoConfig(repo.dir);
      const clock = new SupervisedClock(1_000_000);
      const store = openStore(clock);
      const runner = new FakeSessionRunner(async () => {
        throw new Error("no devd call is expected");
      });
      const worker = fakeWorker([startedReply()]);
      const res = await spawnSession(
        {
          target: { role: "engineer", card: LinearId.parse("A-1") },
          prompt: undefined,
          cwd: repo.dir,
          env: {},
          repo: repo.dir,
          project: "p1",
          repoKey,
        },
        {
          store,
          runner,
          clock,
          logger: new MemoryLogger(clock),
          lockDir: tempDir(),
          rolesDir: tempDir(),
          machines: { hq: { slots: 1, engineers: true } },
          transport: fakeTransport([]),
          worker,
        },
      );
      expect(res.ok && res.value.address).toBe("hq/eng:A-1");
      expect(runner.specs).toHaveLength(1);
      expect(runner.specs[0]?.cwd).toBe(join(repo.dir, ".devd", "worktrees", "A-1"));
      if (repoKey !== undefined) {
        expect(runner.specs[0]?.firstMessage).toContain(
          "Keep all work and verification in your session worktree.",
        );
        expect(runner.specs[0]?.firstMessage).not.toContain(`checkout: ${repo.dir}`);
      }
      expect(worker.calls).toEqual([]);
      expect(store.listSessions()[0]?.machine).toBe("hq");
    },
  );
});

describe("devd spawn engineer on another machine", () => {
  async function cliRig(startAnswer: (stdin: string) => ReturnType<typeof ran> | TimeoutAnswer) {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    const repo = await GitRepo.create({ "README.md": "one\n" }, tempDir());
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        projects: { p1: { repo: repo.dir } },
        machines: { a: { slots: 1, ssh: SSH, repos: { p1: ["/r/a"] } } },
      }),
    );
    writeRepoConfig(repo.dir);
    const clock = new SupervisedClock(1_000_000);
    const transport = routedTransport((call) => {
      if (call.argv.join(" ") === "devd --version") return ran(0, TEST_VERSION);
      const set = configuredWorker(call.argv);
      if (set !== undefined) return set;
      if (call.argv.join(" ") === "devd worker start") return startAnswer(call.opts.stdin ?? "");
      return unreachable();
    });
    const runner = new FakeSessionRunner(async () => {
      throw new Error("no devd call is expected");
    });
    async function cli(argv: readonly string[]) {
      let out = "";
      let errText = "";
      const deps: CliDeps = {
        clock,
        cwd: repo.dir,
        which: whichAll,
        probe: fakeProbe(),
        version: TEST_VERSION,
        tracker: () => {
          throw new Error("no tracker is reached");
        },
        reviewer: () => {
          throw new Error("no reviewer is reached");
        },
        verifyResults: storedVerifyResults,
        git: gitRunner,
        codeHost: () => {
          throw new Error("no code host is reached");
        },
        env: {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          PATH: "/usr/bin:/bin",
          HOME: home,
        },
        transport,
        runner: runner.factory(),
        readStdin: async () => "",
        out: (t) => {
          out += t;
        },
        err: (t) => {
          errText += t;
        },
      };
      if (argv[0] === "spawn" && argv[1] === "engineer" && argv.includes("--card")) {
        const db = store();
        try {
          cacheLaunchCard(db, argv[argv.indexOf("--card") + 1] ?? "", clock.now());
        } finally {
          db.close();
        }
      }
      // These tests isolate lifecycle/placement; guard behavior has its own router tests.
      const command =
        argv[0] === "spawn" && argv[1] === "engineer"
          ? [...argv, "--override", "--reason", "lifecycle placement fixture"]
          : argv;
      const code = await main(command, deps);
      return { code, out, err: errText };
    }
    const store = () => {
      const res = Store.open(join(home, ".devd", "devd.db"), clock);
      if (!res.ok) throw new Error(res.error.kind);
      return res.value;
    };
    return { cli, transport, runner, store };
  }

  type TimeoutAnswer = Result<never, TransportError>;
  // hygiene-allow real-deadline: an expected value, not a wait.
  const timeout = (): TimeoutAnswer => err({ kind: "timeout", timeoutMs: 180_000 });

  test("prints the machine's address and sends the row's id as the attempt", async () => {
    const s = await cliRig((stdin) => {
      const req = StartRequest.parse(JSON.parse(stdin));
      return ran(
        0,
        `${JSON.stringify({
          result: "started",
          session_id: req.attempt,
          name: `eng:${req.card}`,
          handle: "h1",
          cwd: `${req.repo_path}/.devd/worktrees/${req.card}`,
          branch: `devd/${req.card}`,
          secret_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        })}\n`,
      );
    });
    const res = await s.cli(["spawn", "engineer", "--card", "MOX-9", "--project", "p1"]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(res.out).toBe("a/eng:MOX-9\n");
    const starts = s.transport.calls.filter((c) => c.argv.join(" ") === "devd worker start");
    expect(starts).toHaveLength(1);
    const req = StartRequest.parse(JSON.parse(starts[0]?.opts.stdin ?? ""));
    const store = s.store();
    try {
      const rows = store.listSessions();
      expect(rows).toHaveLength(1);
      expect(req.attempt).toBe(rows[0]?.session_id ?? "");
      expect(rows[0]).toMatchObject({ machine: "a", runtime: "remote", handle: "h1" });
    } finally {
      store.close();
    }
    expect(s.runner.specs).toHaveLength(0);
  });

  test("a worker that never answers is an unconfirmed start with exit 1", async () => {
    const s = await cliRig(() => timeout());
    const res = await s.cli(["spawn", "engineer", "--card", "MOX-9", "--project", "p1"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("could not confirm");
    expect(s.transport.calls.filter((c) => c.argv.join(" ") === "devd worker start")).toHaveLength(
      3,
    );
  });

  test("a worker without devd on the ssh PATH is a failed start with exit 1 and no row", async () => {
    const s = await cliRig(() => ran(127, "", "bash: devd: command not found\n"));
    const res = await s.cli(["spawn", "engineer", "--card", "MOX-9", "--project", "p1"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain(
      "devd worker start did not run on a (exit 127): bash: devd: command not found",
    );
    expect(res.err).not.toContain("could not confirm");
    expect(s.transport.calls.filter((c) => c.argv.join(" ") === "devd worker start")).toHaveLength(
      1,
    );
    const store = s.store();
    try {
      expect(store.listSessions()).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe("remote spawn: store migration cards", () => {
  const MIGRATION = { finished: new Set<string>() };
  const M6 = LinearId.parse("MOX-10");

  test("a marked card's reservation holds its event, so a second marked card is refused naming it", async () => {
    const seen: string[] = [];
    const hold: { r?: ReturnType<typeof rig> } = {};
    const r = rig({
      machines: { a: machineA },
      answers: [startedReply()],
      onStart: async () => {
        const events = eventsOf(r.store, "card.migration-started");
        seen.push(JSON.stringify(events.map((e) => e.data)));
        const second = await hold.r?.spawn({ migration: MIGRATION, sessionId: undefined }, M6);
        if (second === undefined) throw new Error("rig missing");
        seen.push(textOf(second));
      },
    });
    hold.r = r;
    const res = await r.spawn({ migration: MIGRATION });
    expect(res.ok).toBe(true);
    expect(seen).toEqual([
      JSON.stringify([{ card: "MOX-9", project: "p1" }]),
      "refused: card MOX-10 adds a store migration while MOX-9 is in progress; nothing was created",
    ]);
    expect(r.worker.starts).toHaveLength(1);
  });

  test("an event that cannot be written leaves no reservation and no start", async () => {
    const r = rig({ machines: { a: machineA }, answers: [startedReply()] });
    const append = r.store.appendEvent.bind(r.store);
    r.store.appendEvent = (kind, data) => {
      if (kind === "card.migration-started") throw new Error("disk full");
      return append(kind, data);
    };
    const res = await r.spawn({ migration: MIGRATION });
    expect(res.ok).toBe(false);
    expect(textOf(res)).toContain("disk full");
    expect(r.worker.starts).toHaveLength(0);
    expect(r.store.listSessions()).toEqual([]);
    expect(eventsOf(r.store, "card.migration-started")).toEqual([]);
  });
});

describe("named repository ownership", () => {
  test("each slot owns its own clone while machine slots stay bounded", async () => {
    let checked = false;
    const r = rig({
      machines: {
        a: {
          ...machineA,
          slots: 3,
          repos: { acmeco: ["/r/acmeco"], production: ["/r/production"] },
        },
      },
      answers: [
        startedReply({ cwd: "/r/acmeco/.devd/worktrees/MOX-9" }),
        startedReply({
          session_id: "22222222-2222-4222-8222-222222222222",
          name: "eng:MOX-10",
          cwd: "/r/acmeco/.devd/worktrees/MOX-10",
          branch: "devd/MOX-10",
        }),
        startedReply({
          session_id: "33333333-3333-4333-8333-333333333333",
          name: "eng:MOX-11",
          cwd: "/r/production/.devd/worktrees/MOX-11",
          branch: "devd/MOX-11",
        }),
      ],
      onStart: (store) => {
        checked = true;
        expect(store.liveSessions()[0]).toMatchObject({
          repo_key: "acmeco",
          clone_root: "/r/acmeco",
          project: "images",
        });
      },
    });
    const first = await r.spawn({ project: "images", repoKey: "acmeco" });
    expect(first.ok).toBe(true);
    expect(checked).toBe(true);
    const second = await r.spawn(
      { project: "images", repoKey: "acmeco", sessionId: "22222222-2222-4222-8222-222222222222" },
      LinearId.parse("MOX-10"),
    );
    expect(second.ok).toBe(true);
    expect(r.worker.starts.at(-1)?.req).toMatchObject({
      repo_path: "/home/dev/devd-repos/slot-1/acmeco",
      repo_key: "acmeco",
    });
    expect(r.store.liveSessions()).toHaveLength(2);
    expect(new Set(r.store.liveSessions().map((row) => row.cwd)).size).toBe(2);
    const other = await r.spawn(
      {
        project: "images",
        repoKey: "production",
        sessionId: "33333333-3333-4333-8333-333333333333",
      },
      LinearId.parse("MOX-11"),
    );
    expect(other.ok).toBe(true);
    expect(r.worker.starts.at(-1)?.req).toMatchObject({
      project: "images",
      repo_key: "production",
      repo_path: "/home/dev/devd-repos/slot-2/production",
    });
    const fourth = await r.spawn(
      { project: "images", repoKey: "acmeco", sessionId: "44444444-4444-4444-8444-444444444444" },
      LinearId.parse("MOX-12"),
    );
    expect(fourth.ok).toBe(false);
    expect(textOf(fourth)).toContain("full");
    expect(r.worker.starts).toHaveLength(3);
    r.store.close();
  });
});

test("a shared legacy project and named repository take different clones", async () => {
  const r = rig({
    machines: { a: { ...machineA, slots: 3, repos: { acmeco: ["/r/f1", "/r/f2"] } } },
    answers: [startedReply(), startedReply({ session_id: "44444444-4444-4444-8444-444444444444" })],
  });
  expect((await r.spawn({ project: "images", repoKey: "acmeco" })).ok).toBe(true);
  const second = await r.spawn(
    { project: "acmeco", sessionId: "44444444-4444-4444-8444-444444444444" },
    LinearId.parse("MOX-12"),
  );
  expect(second.ok).toBe(true);
  expect(r.worker.starts.map((s) => s.req.repo_path)).toEqual(["/r/f1", "/r/f2"]);
  r.store.close();
});

test("named spawns take the listed clones, then a clone devd makes for the remaining slot", async () => {
  const r = rig({
    machines: { a: { ...machineA, slots: 3, repos: { acmeco: ["/r/f1", "/r/f2"] } } },
    answers: [
      startedReply(),
      startedReply({ session_id: "55555555-5555-4555-8555-555555555555" }),
      startedReply({ session_id: "66666666-6666-4666-8666-666666666666" }),
    ],
  });
  const named = { project: "images", repoKey: "acmeco" };
  expect((await r.spawn(named)).ok).toBe(true);
  const second = await r.spawn(
    { ...named, sessionId: "55555555-5555-4555-8555-555555555555" },
    LinearId.parse("MOX-13"),
  );
  expect(second.ok).toBe(true);
  expect(r.worker.starts.map((s) => s.req.repo_path)).toEqual(["/r/f1", "/r/f2"]);
  const third = await r.spawn(
    { ...named, sessionId: "66666666-6666-4666-8666-666666666666" },
    LinearId.parse("MOX-14"),
  );
  expect(third.ok).toBe(true);
  expect(r.worker.starts.map((s) => s.req.repo_path)).toEqual([
    "/r/f1",
    "/r/f2",
    "/home/dev/devd-repos/slot-2/acmeco",
  ]);
  r.store.close();
});

test("worker CLI starts the selected named repository and records its clone", async () => {
  const w = await setup();
  const second = await GitRepo.create({ "README.md": "second repository\n" }, tempDir());
  writeRepoConfig(second.dir);
  writeFileSync(
    join(w.home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      projects: {
        images: {
          repo: w.repo.dir,
          repos: {
            acmeco: { path: w.repo.dir },
            production: { path: second.dir },
          },
        },
      },
    }),
  );
  const first = await w.start({ project: "images", repo_key: "production", repo_path: second.dir });
  expect(first.err).toBe("");
  expect(first.code).toBe(0);
  expect(w.fake.specs[0]?.cwd).toBe(join(second.dir, ".devd", "worktrees", "A-1"));
  expect(w.inStore((store) => store.listSessions()[0])).toMatchObject({
    project: "images",
    repo_key: "production",
    clone_root: second.dir,
  });
  const other = await w.start({
    attempt: "22222222-2222-4222-8222-222222222222",
    card: "A-2",
    project: "images",
    repo_key: "acmeco",
    repo_path: w.repo.dir,
  });
  expect(other.err).toBe("");
  expect(other.code).toBe(0);
  expect(w.fake.specs[1]?.cwd).toBe(join(w.repo.dir, ".devd", "worktrees", "A-2"));
  const shared = await w.start({
    attempt: "33333333-3333-4333-8333-333333333333",
    card: "A-3",
    project: "images",
    repo_key: "acmeco",
    repo_path: w.repo.dir,
  });
  expect(shared.err).toBe("");
  expect(shared.code).toBe(0);
  const path = join(w.repo.dir, ".devd", "worktrees", "A-3");
  expect(w.fake.specs[2]?.cwd).toBe(path);
  expect(mainCheckout(path)).toEqual(ok(w.repo.dir));
  expect(w.inStore((store) => store.liveSessions()).map((row) => row.cwd)).toContain(path);
});

describe("existing worktree adoption", () => {
  test("HQ inspects and pins the remote clone, forwards the path, and retains the worker branch", async () => {
    const path = "/old-queue/existing";
    const root = "/r/a";
    const transport = fakeTransport([
      { machine: "a", argv: ["devd", "--version"], result: ran(0, VERSION) },
      ...[path, root].map((cwd) => ({
        machine: "a",
        argv: ["git", "-C", cwd, "rev-parse", "--show-toplevel"],
        result: ran(0, cwd),
      })),
      ...[path, root].map((cwd) => ({
        machine: "a",
        argv: ["git", "-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"],
        result: ran(0, `${root}/.git`),
      })),
      {
        machine: "a",
        argv: ["git", "-C", path, "symbolic-ref", "--quiet", "--short", "HEAD"],
        result: ran(0, "existing-feature"),
      },
    ]);
    const r = rig({
      machines: { a: machineA },
      transport,
      answers: [startedReply({ cwd: path, branch: "existing-feature" })],
    });
    try {
      const result = await r.spawn({ machine: "a", existingWorktree: path });
      expect(result.ok).toBe(true);
      expect(r.worker.starts[0]?.req).toMatchObject({ repo_path: root, existing_worktree: path });
      expect(r.store.getWorktree(CARD, "a")).toMatchObject({
        path,
        branch: "existing-feature",
        clone_root: root,
        retained: true,
      });
      expect(r.store.getSession(ID)).toMatchObject({ machine: "a", cwd: path, clone_root: root });
    } finally {
      r.store.close();
    }
  });

  test("worker preserves the actual branch and unfinished files, and retries the same attempt", async () => {
    const w = await setup();
    const path = join(tempDir(), "existing");
    await w.repo.git(["worktree", "add", "-b", "existing-feature", path]);
    writeFileSync(join(path, "README.md"), "unfinished tracked change\n");
    writeFileSync(join(path, "notes.txt"), "unfinished untracked change\n");
    expect(mainCheckout(path)).toEqual(ok(w.repo.dir));
    const head = await w.repo.git(["rev-parse", "HEAD"]);
    writeRepoConfig(w.repo.dir, { setup: ["sh", "-c", "exit 99"] });
    w.inStore((store) =>
      store.recordWorktree({
        card_id: "A-1",
        machine: "hq",
        path,
        branch: "existing-feature",
        created_at: 1,
      }),
    );
    const started = await w.start({ existing_worktree: path });
    expect(started.code).toBe(0);
    expect(JSON.parse(started.out).branch).toBe("existing-feature");
    expect(w.fake.specs[0]?.cwd).toBe(path);
    expect(w.inStore((store) => store.getWorktree("A-1", "hq"))).toMatchObject({
      path,
      branch: "existing-feature",
      clone_root: w.repo.dir,
      retained: true,
    });
    const retry = await w.start({ existing_worktree: path });
    expect(retry.code).toBe(0);
    expect(w.fake.specs).toHaveLength(1);
    expect((await w.cli(["worker", "stop"], JSON.stringify({ session_id: ID }))).code).toBe(0);
    const plain = await w.start({ attempt: "33333333-3333-4333-8333-333333333333" });
    expect(plain.code).not.toBe(0);
    expect(w.fake.specs).toHaveLength(1);
    const resumed = await w.cli(
      ["worker", "resume"],
      JSON.stringify({ session_id: ID, message: "continue" }),
    );
    expect(resumed.code).toBe(0);
    const store = w.store();
    try {
      const row = store.getWorktree("A-1", "hq");
      if (row === null) throw new Error("missing inherited worktree record");
      const removal = await removeWorktree(row, store, async () => {
        throw new Error("retained worktree cleanup must not invoke git");
      });
      expect(removal.ok).toBe(false);
      expect(store.getWorktree("A-1", "hq")?.retained).toBe(true);
    } finally {
      store.close();
    }
    expect(readFileSync(join(path, "README.md"), "utf8")).toBe("unfinished tracked change\n");
    expect(readFileSync(join(path, "notes.txt"), "utf8")).toBe("unfinished untracked change\n");
    expect(await w.repo.git(["rev-parse", "existing-feature"])).toBe(head);
  });

  test("an inherited path cannot be started under another live card", async () => {
    const w = await setup();
    const path = join(tempDir(), "owned");
    await w.repo.git(["worktree", "add", "-b", "owned-feature", path]);
    expect((await w.start({ existing_worktree: path })).code).toBe(0);
    const second = await w.start({
      existing_worktree: path,
      card: "A-2",
      attempt: "33333333-3333-4333-8333-333333333333",
    });
    expect(second.code).not.toBe(0);
    expect(w.fake.specs).toHaveLength(1);
  });

  test("an unknown pinned machine refuses without starting or waking any machine", async () => {
    const r = rig({ machines: { a: machineA }, answers: [] });
    try {
      const result = await r.spawn({ machine: "missing", existingWorktree: "/existing" });
      expect(result.ok).toBe(false);
      expect(r.execCalls).toHaveLength(0);
      expect(r.store.liveSessions()).toHaveLength(0);
    } finally {
      r.store.close();
    }
  });

  test("worker refuses the primary checkout and an unrelated clone without starting", async () => {
    const w = await setup();
    const unrelated = await GitRepo.create({ "other.txt": "other" });
    const detached = join(tempDir(), "detached");
    await w.repo.git(["worktree", "add", "--detach", detached]);
    for (const path of [w.repo.dir, unrelated.dir, detached]) {
      const result = await w.start({ existing_worktree: path });
      expect(result.code).not.toBe(0);
      expect(w.fake.specs).toHaveLength(0);
    }
  });
});
