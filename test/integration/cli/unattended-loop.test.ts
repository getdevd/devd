import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { SHIP_DEADLINE_MS } from "../../../src/ship/ship.ts";
import { TICK_READS_PER_PASS } from "../../../src/tick/calls.ts";
import { recordPark } from "../../../src/tick/park.ts";
import type { TickSeams } from "../../../src/tick/types.ts";
import { budget } from "../../helpers/budget.ts";
import { engineerRepo, ID1 } from "../../helpers/engineer-repo.ts";
import {
  type DevdCall,
  FakeSessionRunner,
  type FakeStep,
  inProcessDevd,
} from "../../helpers/fake-runner.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { configuredWorker } from "../../helpers/fake-worker.ts";
import { tagInstalledRelease } from "../../helpers/installed-release.ts";
import { writeRepoConfig } from "../../helpers/preflight.ts";
import { roomyWorker } from "../../helpers/roomy-worker.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// Three cards ship, one after another and two at once. Each ship is a few steps of ~25
// git children, and every card also commits and takes a key.
setDefaultTimeout(budget({ git: 30, calls: 12, callMs: SHIP_DEADLINE_MS }));

const [A, B, C] = ["A-1", "A-2", "A-3"];
const PASSES = 12;
const MINUTE = 60_000;

const Inbox = z.object({ messages: z.array(z.object({ id: z.number() })) });
const Cards = z.array(z.object({ id: z.string() }));

type Repo = Awaited<ReturnType<typeof engineerRepo>>;

/** The state of the world after one `devd poll` pass. */
type Snapshot = {
  readonly states: Readonly<Record<string, string>>;
  /** The Engineer rows that exist, by card. */
  readonly engineers: readonly string[];
  readonly running: number;
  readonly told: readonly string[];
  readonly landed: readonly string[];
};

/** Takes every Engineer's turn in order: commit, verify, review, ship to a merge, post-merge verdict, done. */
function engineerSteps(t: Repo, card: string): FakeStep[] {
  const via = (argv: readonly string[]): FakeStep => ({
    kind: "run",
    run: async (call) => void (await call(argv)),
  });
  return [
    {
      kind: "run",
      run: async () => {
        t.repo.config({}, t.worktree(card));
        t.repo.writeIn(
          t.worktree(card),
          ".devd/check.json",
          JSON.stringify({ no_behaviour: "a test fixture" }),
        );
        await t.commit(card, "src/greet.ts", `export const id = "${card}";\n`, "Add the card code");
      },
    },
    // The fixture supplies its dummy tracker key for the worker's explicit card read.
    {
      kind: "run",
      run: async (call) =>
        void (await call(["card", "show", card, "--body"], {
          DEVD_TEST_KEY_ONE: t.env.DEVD_TEST_KEY_ONE,
        })),
    },
    via(["verify", "--card", card, "--check", ".devd/check.json"]),
    via(["review", "--card", card]),
    via(["verify", "--full", "--card", card]),
    via(["ship", card, "--follow"]),
    // The post-merge check is a model call; a PASS for the landing stands in for it.
    { kind: "run", run: async () => t.storePmvPass(card) },
    via(["done", "--card", card]),
  ];
}

/**
 * The TL's turn on every wake, as roles/tl.md orders it, ending idle.
 *
 * Known gap, decided with the TL: a TL session holds no tracker key, and `devd card
 * list` and `devd spawn` need one to read the tracker. So a real unattended TL cannot
 * list or spawn yet; a separate card fixes that. Until it lands, these two calls, and
 * only these, get the key here. Every other TL call is keyless; the Engineer's explicit card read uses the same dummy key.
 */
function tlSteps(t: Repo): FakeStep[] {
  const key = { DEVD_TEST_KEY_ONE: t.env.DEVD_TEST_KEY_ONE };
  return [
    {
      kind: "run",
      run: async (call) => {
        const inbox = await call(["inbox", "--json"]);
        const { messages } = Inbox.parse(JSON.parse(inbox.out));
        for (const m of messages) await call(["ack", String(m.id)]);
        // Starting the Engineers of ready cards is `devd tick`'s; the TL only reads the list.
        const list = ["card", "list", "--ready", "--project", "p1", "--json"];
        Cards.parse(JSON.parse((await call(list, key)).out));
        // The end of the turn: the Stop hook leaves the session live and idle.
        t.db((s) => s.setIdleSince(ID1, t.clock.now()));
      },
    },
  ];
}

/** Carry either a session secret or the bare launch proof through the worker-key transport. */
function forwardedInput(
  machine: string,
  argv: readonly string[],
  at: number,
  workerHome: string,
  stdin: string,
) {
  if (machine !== "hq") return { env: { HOME: workerHome }, stdin };
  const forwarded = Object.fromEntries(
    argv.slice(argv.indexOf("env") + 1, at).map((word) => {
      const split = word.indexOf("=");
      return [word.slice(0, split), word.slice(split + 1)];
    }),
  );
  return { env: { ...forwarded, DEVD_SESSION_SECRET: stdin.replace(/\n$/, "") }, stdin: "" };
}

/**
 * The poll runs only `ssh` through its exec seam. The config names a worker host that does not
 * exist, and a real ssh to it waits 10 s for a name that never resolves. The stand-in answers at
 * once with what ssh prints for an unknown host, so the login check warns, as before.
 */
const unknownHost: NonNullable<CliDeps["exec"]> = async (req) => {
  if (basename(req.cmd) !== "ssh") throw new Error(`the poll ran ${req.cmd}, not ssh`);
  return ok({
    pid: 0,
    exitCode: 255,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "ssh: Could not resolve hostname w1.net: Name or service not known\n",
    truncated: false,
    durationMs: 0,
  });
};

const CRIT = "\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It works.";

test.each(["parked", "waiting for an answer"])(
  "a scheduled wake offers the backlog draft when Ready cards are %s",
  async (held) => {
    const t = await engineerRepo();
    const home = join(t.repo.home, ".devd");
    const path = join(home, "config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.connections.one.states.backlog = "Building";
    config.tick = { auto_spawn: true, ready_floor: held === "parked" ? 26 : 0 };
    config.machines = {
      hq: { slots: 4 },
      w1: {
        slots: 4,
        ssh: { host: "w1.net", user: "dev", key: "/keys/id" },
        repos: { p1: [t.repo.dir] },
      },
    };
    config.projects.p1 = {
      ...config.projects.p1,
      tracker_project: "tracker-project",
      spec: {
        evidence: {
          sandbox: {
            origin: "https://fixture.invalid",
            credential_file: "/unused/evidence",
            access_identity: "fixture",
          },
        },
      },
    };
    writeFileSync(path, JSON.stringify(config));
    writeFileSync(join(home, "poll.env"), `DEVD_TEST_KEY_ONE=${t.env.DEVD_TEST_KEY_ONE}\n`, {
      mode: 0o600,
    });
    const project = { projectId: "tracker-project", projectName: "Tracker project" };
    const ready = Array.from({ length: TICK_READS_PER_PASS }, (_, i) => `A-${i + 1}`);
    const draft = `A-${ready.length + 1}`;
    for (const card of ready)
      t.tracker.put(card, "Todo", `Card ${card}`, `Waiting for an owner.${CRIT}`, project);
    t.tracker.put(draft, "Building", "Check the proposed fix", "Unreviewed draft.", project);
    expect((await t.cli(["spawn", "tl", "--project", "p1"])).code).toBe(0);
    await t.runner.drain();
    Object.assign(t.runner, { probeLive: async () => ok(true) });
    t.runner.panes.set(ID1, "live");
    t.db((store) => {
      store.setIdleSince(ID1, 5);
      for (const card of ready) {
        if (held === "parked")
          recordPark(store, { card, project: "p1", reason: "waiting", by: "owner", until: null });
        else
          store.addMessage({
            kind: "session-ask",
            type: "ask",
            from: ID1,
            to: "owner",
            text: "waiting",
            card_id: card,
          });
      }
    });
    const hasDraftWake = () =>
      t.db((store) =>
        store
          .messagesOf(["tl:p1"])
          .some((message) => message.text.includes(`${draft} needs grooming`)),
      );
    for (let pass = 0; pass < 2; pass++) {
      t.clock.advance(3 * MINUTE);
      const before = t.tracker.calls.length;
      const poll = t.depsOf();
      expect(
        await main(["poll"], {
          ...poll.deps,
          exec: unknownHost,
          tick: { seams: { worker: roomyWorker } },
        }),
      ).toBe(0);
      const cardReads = t.tracker.calls.slice(before).filter((call) => call.op === "card");
      expect(cardReads.length).toBeLessThanOrEqual(TICK_READS_PER_PASS);
      if (pass === 0 && held !== "parked") {
        // This pass spends its allowance on the Ready list before it reaches the idle lead.
        expect(cardReads).toHaveLength(TICK_READS_PER_PASS);
        expect(cardReads).not.toContainEqual(expect.objectContaining({ id: draft }));
        expect(hasDraftWake()).toBe(false);
      }
    }
    expect(hasDraftWake()).toBe(true);
  },
);

/**
 * Runs the loop with only `devd poll` called from outside. Every poll is followed by the
 * sessions that start or wake in it playing out, as they would beside it.
 */
async function unattended(opts: { failMoves: boolean; retainedVerifier?: true }) {
  // The two tests run at once: each keeps its repo until the file ends.
  const t = await engineerRepo(
    {},
    lastingTempDir("devd-loop-", () => {}),
  );
  t.tracker.put(A, "Todo", "First card", `The first card.${CRIT}`, { rank: 1 });
  t.tracker.put(B, "Todo", "Second card", `Needs the first.${CRIT}`, {
    rank: 2,
    blockedByCards: [A],
  });
  t.tracker.put(C, "Todo", "Third card", `Stands alone.${CRIT}`, { rank: 3 });
  for (const card of [A, B, C]) t.approveSpec(card);
  t.runner.script = (spec) =>
    spec.target.role === "engineer" ? engineerSteps(t, spec.target.card) : [];
  t.runner.onResume.tl = tlSteps(t);

  // The fixture: a live TL, idle, outside the recorded calls.
  expect((await t.cli(["spawn", "tl", "--project", "p1"])).code).toBe(0);
  await t.runner.drain();
  Object.assign(t.runner, { probeLive: async () => ok(true) });
  t.runner.panes.set(ID1, "live");
  t.db((s) => s.setIdleSince(ID1, 5));
  // The tick now owns Done acceptance instead of a queued review move forcing Done.
  // Give its normal HQ connection reader the same fixture key as the command seam.
  writeFileSync(
    join(t.repo.home, ".devd", "poll.env"),
    `DEVD_TEST_KEY_ONE=${t.env.DEVD_TEST_KEY_ONE}\n`,
    { mode: 0o600 },
  );
  const configPath = join(t.repo.home, ".devd", "config.json");
  const plain = readFileSync(configPath, "utf8");
  // HQ and a worker use separate stores and the real worker protocol over a fake transport.
  writeFileSync(
    configPath,
    JSON.stringify({
      ...JSON.parse(plain),
      tick: { auto_spawn: true },
      machines: {
        hq: { slots: 4 },
        w1: {
          slots: 4,
          ssh: { host: "w1.net", user: "dev", key: "/keys/id" },
          // The one clone is listed for every slot: the cards of this loop share it.
          repos: { p1: [t.repo.dir, t.repo.dir, t.repo.dir, t.repo.dir] },
        },
      },
    }),
  );
  const workerHome = lastingTempDir("devd-loop-worker-", () => {});
  mkdirSync(join(workerHome, ".devd"));
  cpSync(join(t.repo.home, ".devd", "roles"), join(workerHome, ".devd", "roles"), {
    recursive: true,
  });
  writeFileSync(
    join(workerHome, ".devd", "config.json"),
    JSON.stringify({
      ...JSON.parse(plain),
      hq: { host: "hq.fake", user: "dev", key: "/keys/id" },
    }),
  );
  const workerRunner: FakeSessionRunner = new FakeSessionRunner(
    inProcessDevd({
      ...t.depsOf().deps,
      get transport() {
        return transport;
      },
      runner: (deps) => workerRunner.factory()(deps),
    }),
  );
  workerRunner.script = (spec) =>
    spec.target.role === "engineer" && spec.target.verifier !== true
      ? engineerSteps(t, spec.target.card)
      : [];
  const transport: Transport = {
    async exec(machine, argv, options) {
      if (
        opts.retainedVerifier &&
        argv[0] === "git" &&
        argv[1] === "-C" &&
        (argv[2] === t.repo.dir || argv[2] === join(t.repo.dir, "retained"))
      ) {
        return ran(0, await t.repo.gitIn(argv[2], argv.slice(3)));
      }
      const set = answeredBeforeDevd(argv, t.machine.version);
      if (set !== undefined) return set;
      const at = argv.indexOf("devd");
      if (at < 0) throw new Error(`not a devd call: ${argv.join(" ")}`);
      const { env, stdin } = forwardedInput(machine, argv, at, workerHome, options.stdin ?? "");
      const nested = t.depsOf(undefined, env, stdin);
      const code = await main(argv.slice(at + 1), {
        ...nested.deps,
        runner: machine === "hq" ? t.runner.factory() : workerRunner.factory(),
        ...(opts.retainedVerifier && machine === "w1" ? { underSshd: () => true } : {}),
      });
      return ran(code, nested.out(), nested.err());
    },
  };
  t.machine.transport = transport;
  const remoteSpawn: TickSeams["spawn"] = async (argv, cwd) => {
    const nested = t.depsOf(cwd);
    const exitCode = await main(argv, nested.deps);
    return { exitCode, stdout: nested.out(), stderr: nested.err() };
  };
  if (opts.failMoves) t.tracker.failOps.add("setState");

  const argvs: (readonly string[])[] = [];
  const snapshots: Snapshot[] = [];
  async function runPass(command = "poll", overrides: Partial<CliDeps> = {}): Promise<number> {
    t.clock.advance(MINUTE);
    const argv = [command];
    argvs.push(argv);
    const polled = t.depsOf();
    const code = await main(argv, {
      ...polled.deps,
      exec: unknownHost,
      ...overrides,
      tick: { seams: { spawn: remoteSpawn, worker: roomyWorker, ...overrides.tick?.seams } },
    });

    while (t.runner.queued || workerRunner.queued) {
      if (workerRunner.queued) await workerRunner.drain();
      if (t.runner.queued) await t.runner.drain();
    }
    return code;
  }
  const snapshot = (): Snapshot =>
    t.db((s) => ({
      states: Object.fromEntries([...t.tracker.cards].map(([id, c]) => [id, c.state.name])),
      engineers: s
        .listSessions()
        .filter((r) => r.role === "engineer")
        .map((r) => r.card_id ?? ""),
      running: s.runningSessions().filter((r) => r.role === "engineer").length,
      told: s.toldReadyCards("p1"),
      landed: [A, B, C].filter((card) => s.getCard(CardId.parse(card))?.merge_time != null),
    }));

  const codes: number[] = [];
  if (opts.retainedVerifier) {
    const card = CardId.parse(A);
    const path = join(t.repo.dir, "retained");
    const commit = (await t.repo.git(["rev-parse", "HEAD"])).trim();
    const description =
      "## Acceptance criteria\nC1 | kind: post-deploy | actor: verifier | host: local | output: /var/proofs/out.txt | assert: Verify the landing.";
    await t.repo.git(["worktree", "add", "-b", "retained-feature", path]);
    writeRepoConfig(t.repo.dir, {
      pmv_environment: { name: "local", base_url: "http://127.0.0.1:9", version_path: "/version" },
    });
    t.tracker.put(A, "Done", "Verify the landed card", description);
    t.tracker.cards.delete(B);
    t.tracker.cards.delete(C);
    t.db((s) => {
      const engineer = "00000000-0000-4000-8000-000000000029";
      s.insertSession({
        session_id: engineer,
        name: `eng:${A}`,
        role: "engineer",
        card_id: A,
        project: "p1",
        machine: "w1",
        runtime: "fake",
        handle: engineer,
        cwd: path,
        status: "running",
        started_at: t.clock.now() - 1,
      });
      s.recordSessionExit(engineer, "done");
      s.recordWorktree({
        card_id: A,
        machine: "w1",
        path,
        branch: "retained-feature",
        retained: true,
        clone_root: t.repo.dir,
        created_at: t.clock.now(),
      });
      s.saveCardText({
        card_id: LinearId.parse(A),
        connection: "one",
        title: "Verify the landed card",
        description,
        saved_at: t.clock.now(),
      });
      s.recordMerge({
        card_id: card,
        repo: t.repo.dir,
        merge_time: t.clock.now(),
        card_class: "1-3",
      });
      s.recordLanding(card, commit);
      s.appendEvent("card.landed", { card: A, connection: "one", seq: 1, commit, repos: [] });
    });
    await tagInstalledRelease(t.repo.dir, commit);
    const code = await runPass("tick", {
      exec: undefined,
      tick: { seams: { httpGet: async () => ({ status: 200, body: commit }) } },
    });
    const row = t.db((s) => s.runningSessions().find((r) => r.card_id === A));
    const errors = t.db((s) => s.cardEventsOfKind(A, "tick.error"));
    expect(errors).toEqual([]);
    expect(code).toBe(0);
    const checkout = join(t.repo.dir, ".devd", "verifier", `${A}-1`);
    expect(row).toMatchObject({ role: "engineer", verifier: true, cwd: checkout });
    expect(row?.name).toBe(`ver:${A}`);
    const cwd = workerRunner.specs.find((spec) => spec.target.role === "engineer")?.cwd;
    expect(cwd).toBe(checkout);
    expect(await t.repo.git(["-C", checkout, "rev-parse", "HEAD"])).toBe(commit);
    console.log(JSON.stringify({ session: row, runnerCwd: cwd, tickErrors: errors }));
    return { t, argvs, snapshots, codes, workerRunner };
  }
  for (let pass = 0; pass < PASSES; pass++) {
    codes.push(await runPass());
    snapshots.push(snapshot());
  }
  return { t, argvs, snapshots, codes, workerRunner };
}

/**
 * Every poll and every scripted call, hooks included, exited 0. With `landed` cards, a
 * spawn of one of them may exit 1 with the landing refusal: its Done move failed, so the
 * tracker still lists it ready.
 */
function expectNoFailures(
  t: Repo,
  codes: readonly number[],
  landed: readonly string[] = [],
  workerCalls: readonly DevdCall[] = [],
) {
  expect(codes).toEqual(Array(PASSES).fill(0));
  const refusal = (c: { argv: readonly string[] }) =>
    c.argv[0] === "spawn" &&
    c.argv[1] === "engineer" &&
    landed.includes(c.argv[3] ?? "") &&
    t.db((s) => s.getCard(CardId.parse(c.argv[3] ?? ""))?.merge_time ?? null) !== null;
  const failed = [...t.runner.calls, ...workerCalls].filter(
    (c) =>
      c.code !== 0 &&
      // The fake runner queues the detached stop, so an in-session done is never confirmed.
      !(
        c.argv[0] === "done" &&
        c.code === 1 &&
        c.err.startsWith("devd done: the stop is not confirmed after 20 s")
      ) &&
      !(
        refusal(c) &&
        c.code === 1 &&
        c.out === "" &&
        c.err === `devd spawn: refused: card ${c.argv[3]} has landed; nothing was created\n`
      ),
  );
  expect(failed.map((c) => [c.argv.join(" "), c.code, c.out, c.err])).toEqual([]);
}

const first = (snapshots: readonly Snapshot[], found: (s: Snapshot) => boolean) =>
  snapshots.findIndex(found);

test("one tick starts a Done card verifier in its own checkout, not the retained worker worktree", async () => {
  await unattended({ failMoves: false, retainedVerifier: true });
});

describe.concurrent("the unattended loop", () => {
  test("three cards finish with only devd poll called from outside", async () => {
    const { t, argvs, snapshots, codes, workerRunner } = await unattended({ failMoves: false });

    // 1: nothing failed, and every card is done, gone and cleaned up.
    expect(argvs).toEqual(Array(PASSES).fill(["poll"]));
    expectNoFailures(t, codes, [], workerRunner.calls);
    for (const card of [A, B, C]) {
      expect(t.db((s) => s.hasCardDone(card))).toBe(true);
      const rows = t.db((s) => s.listSessions()).filter((r) => r.name === `eng:${card}`);
      expect(rows.map((r) => [r.status, r.exit_reason])).toEqual([["gone", "done"]]);
      expect(existsSync(t.worktree(card))).toBe(false);
      expect(t.tracker.cards.get(card)?.state.name).toBe("Done");
    }
    expect(t.db((s) => s.runningSessions()).filter((r) => r.role === "engineer")).toEqual([]);

    // 2: B starts only after A is done; two Engineers at most run at once.
    const aDone = first(snapshots, (s) => s.states[A] === "Done");
    const bStarted = first(snapshots, (s) => s.engineers.includes(B));
    expect(aDone).toBeGreaterThanOrEqual(0);
    expect(aDone).toBeLessThanOrEqual(bStarted);
    for (const s of snapshots) if (s.engineers.includes(B)) expect(s.states[A]).toBe("Done");
    expect(first(snapshots, (s) => s.engineers.includes(A))).toBeLessThan(3);
    expect(first(snapshots, (s) => s.engineers.includes(C))).toBeLessThan(3);
    expect(Math.max(...snapshots.map((s) => s.running))).toBeLessThanOrEqual(2);

    // 3: The tick accepts A after it lands; the following project read can tell B.
    expect(aDone).toBeGreaterThan(0);
    expect(snapshots[aDone - 1]?.landed).toContain(A);
    expect(snapshots[aDone - 1]?.states[A]).not.toBe("Done");
    expect(snapshots[aDone - 1]?.told).not.toContain(B);
    const bTold = first(snapshots, (s) => s.told.includes(B));
    expect(bTold).toBeGreaterThanOrEqual(aDone);
    expect(bTold).toBeLessThanOrEqual(aDone + 1);
    expect(bStarted).toBeGreaterThanOrEqual(aDone);
    const spawnedB = t
      .db((s) => s.eventsOfKind("tick.act"))
      .filter((e) => e.data.key === `spawn:${B}`);
    expect(spawnedB).toHaveLength(1);

    // 4: the owner was never asked or prompted.
    expect(t.db((s) => s.eventsOfKind("owner_prompt"))).toEqual([]);
    // The scripted TL posts no closeouts, so tick's closeout notices reach the owner; nothing else does.
    // The repeated tick.error tell goes to the EM, not the owner.
    const asked = t
      .db((s) => s.messagesOf(["owner"]))
      .filter(
        (m) =>
          !m.text.includes("landed with no closeout") &&
          !m.text.endsWith("no reply needed") &&
          m.to_addr !== "em" &&
          // The tick's wake of the idle TL, which the TL fixture now makes possible.
          !(m.to_addr === "tl:p1" && m.text.startsWith("devd tick: worker ")) &&
          // The tick's notice to the TL that three cards merged and a release is due.
          !(m.to_addr === "tl:p1" && m.text.startsWith("devd tick: a release is due: ")),
      );
    expect(asked).toEqual([]);
    // The passes ran the release-due rule: the TL got one notice that names all three cards.
    const due = t
      .db((s) => s.messagesOf(["owner"]))
      .filter((m) => m.to_addr === "tl:p1" && m.text.startsWith("devd tick: a release is due: "));
    expect(due).toHaveLength(1);
    for (const card of [A, B, C]) expect(due[0]?.text).toContain(card);
    for (const card of [A, B, C])
      expect(t.db((s) => s.countStopsByCard().get(card)?.owner_prompts ?? 0)).toBe(0);
  });

  test("with no card move applied, A never reaches Done and B never starts", async () => {
    const { t, argvs, snapshots, codes, workerRunner } = await unattended({ failMoves: true });
    expect(argvs).toEqual(Array(PASSES).fill(["poll"]));
    expectNoFailures(t, codes, [A, B, C], workerRunner.calls);
    // The poll tried to apply the Done move, and the tracker refused it.
    expect(t.tracker.calls).toContainEqual({ op: "setState", id: A, stateId: "s-done" });
    const last = snapshots.at(-1);
    expect(last?.states[A]).not.toBe("Done");
    expect(snapshots.flatMap((s) => s.engineers)).not.toContain(B);
    expect(t.db((s) => s.listSessions()).some((r) => r.name === `eng:${B}`)).toBe(false);
    expect(last?.landed).toContain(A);
  });
});

/** The probe and the worker setup reads, which no nested devd call answers. */
function answeredBeforeDevd(argv: readonly string[], version: string) {
  return argv.join(" ") === "devd --version" ? ran(0, `${version}\n`) : configuredWorker(argv);
}
