/**
 * Free worker slots are filled by the real `devd tick` and the real `devd spawn` in a temporary
 * HOME with persistent state: only the worker's reply to ssh is scripted. Passes that run at
 * once, a restart and a lowered worker limit never give a card two starts or a worker more
 * sessions than its limit.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import type { Transport, TransportError } from "../../../src/remote/transport.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { configuredWorker, routedTransport, startedReply } from "../../helpers/fake-worker.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "../../helpers/preflight.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(60_000);

const SSH = { host: "vm", user: "dev", key: "/k" };
const CARD_TEXT =
  "## Goal\n\ng\n\n## Acceptance criteria\n\nC1 | kind: e2e | actor: verifier | host: local | output: /var/proofs/proof.txt | assert: it works\n";

async function world(o: {
  slots: number;
  cap: number;
  cards: number;
  dayUsd?: number;
  maxEngineers?: number;
  lostReplies?: number;
  holdFirstStart?: boolean;
}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const repo = await GitRepo.create({ "README.md": "one\n" }, tempDir());
  writeRepoConfig(repo.dir);
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 }, w1: { slots: o.slots, ssh: SSH, repos: { p: ["/r/w1"] } } },
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: repo.dir, connection: "c" } },
      tick: { auto_spawn: true },
      ...(o.maxEngineers === undefined ? {} : { maxEngineers: o.maxEngineers }),
      ...(o.dayUsd === undefined ? {} : { spend: { day_usd: o.dayUsd } }),
      watchdog: { minutes: 0, idle_minutes: 0 },
    }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const tracker = new FakeTracker(
    ["Backlog", "Todo", "In Progress", "In Review", "Done"].map((name) => ({
      id: `s-${name}`,
      name,
    })),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  passTodoCards(tracker, (body) => body(opened.value));
  for (let i = 1; i <= o.cards; i++) tracker.put(`MOX-${i}`, "Todo", `Card ${i}`, CARD_TEXT);
  for (const [card, description] of tracker.descriptions)
    opened.value.saveCardText({
      card_id: LinearId.parse(card),
      connection: "c",
      title: tracker.cards.get(card)?.title ?? card,
      description,
      saved_at: clock.now(),
    });
  const leads = addLiveTl(opened.value, ["p"], clock.now());
  opened.value.close();
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  for (const id of leads.status_.keys()) {
    runner.statusOf.set(id, ok("running"));
    runner.panes.set(id, "live");
  }
  Object.assign(runner, { probeLive: async () => ok(true) });
  const started: string[] = [];
  const attempts = new Set<string>();
  let cap = o.cap;
  let lost = o.lostReplies ?? 0;
  const quiet = (verb: string, stdin: string) => {
    const id: string = JSON.parse(stdin).session_id ?? "";
    const read =
      verb === "idle"
        ? { result: "ok", session_id: id, idle_s: 0 }
        : { result: "ok", session_id: id, quiet_s: 1, tool_running: true };
    return ran(0, JSON.stringify(read));
  };
  /** Every started session is running on the worker. */
  const scan = (stdin: string) => {
    const ids: string[] = JSON.parse(stdin).session_ids ?? [];
    const sessions = ids.map((id) => ({
      session_id: id,
      status: {
        result: "running",
        session_id: id,
        name: `eng:${started[[...attempts].indexOf(id)]}`,
        handle: "h1",
        cwd: "/w1",
      },
      activity: { result: "ok", session_id: id, quiet_s: 1, tool_running: true },
      idle: { result: "ok", session_id: id, idle_s: 0 },
      pane: { result: "ok", text: "working" },
    }));
    return ran(0, JSON.stringify({ result: "ok", sessions }));
  };
  const start = (stdin: string, timeoutMs: number): Result<RunOutput, TransportError> => {
    const req = StartRequest.parse(JSON.parse(stdin));
    // The worker keeps one session per attempt: a repeat of the same request is the same start.
    if (!attempts.has(req.attempt)) {
      attempts.add(req.attempt);
      runner.statusOf.set(req.attempt, ok("running"));
      runner.panes.set(req.attempt, "live");
      started.push(req.card);
    }
    // A start the worker took but whose reply never came back, as after an admission timeout.
    if (lost > 0) {
      lost--;
      return err({ kind: "timeout", timeoutMs });
    }
    const reply = startedReply({ name: `eng:${req.card}`, session_id: req.attempt });
    return ran(0, JSON.stringify(reply.ok ? reply.value : {}));
  };
  const transport = routedTransport((call) => {
    const known = configuredWorker(call.argv, ["p"]);
    if (known !== undefined) return known;
    const [, , verb] = call.argv;
    if (verb === "live")
      return ran(
        0,
        JSON.stringify({
          result: "ok",
          sessions: [...attempts].map((id, i) => ({ session_id: id, name: `eng:${started[i]}` })),
          foreign: [],
          load1: 0.1,
          cores: 4,
          box: { n: started.length, cap },
        }),
      );
    if (verb === "activity" || verb === "idle") return quiet(verb, call.opts.stdin ?? "{}");
    if (verb === "scan") return scan(call.opts.stdin ?? "{}");
    if (verb === "start") return start(call.opts.stdin ?? "{}", call.opts.timeoutMs);
    return ran(0, TEST_VERSION);
  });
  // The first start can wait on a gate the test opens. The wait is a promise, not a timer: the
  // worker took the start and its reply outlasts the admission deadline until the test says so.
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let entered!: () => void;
  const inFlight = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let held = false;
  const slow: Transport = {
    exec: async (machine, argv, opts) => {
      if (o.holdFirstStart === true && argv[2] === "start" && !held) {
        held = true;
        entered();
        await gate;
      }
      return transport.exec(machine, argv, opts);
    },
  };
  const deps: CliDeps = {
    clock,
    cwd: repo.dir,
    env: { HOME: home, K: "key", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    out: () => {},
    err: () => {},
    which: whichAll,
    probe: fakeProbe(),
    version: TEST_VERSION,
    tracker: fakeFactory({ c: tracker }).factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    transport: slow,
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
  };
  /** Each call reopens the database, as a restarted `devd tick` does. */
  const engineers = () => {
    const r = Store.open(dbPath, clock);
    if (!r.ok) throw new Error(r.error.kind);
    const names = r.value
      .listSessions()
      .filter((s) => s.role === "engineer")
      .map((s) => s.name)
      .sort();

    r.value.close();
    return names;
  };
  return {
    home,
    events: (kind: string) => {
      const r = Store.open(dbPath, clock);
      if (!r.ok) throw new Error(r.error.kind);
      const rows = r.value.eventsOfKind(kind).map((e) => e.data);
      r.value.close();
      return rows;
    },
    started,
    inFlight,
    open: () => open(),
    engineers,
    tick: () => main(["tick"], deps),
    setCap: (n: number) => {
      cap = n;
    },
  };
}

const once = (names: readonly string[]) => [...new Set(names)].length === names.length;

test("three free slots and three ready cards: passes at once and a restart start each card once", async () => {
  const w = await world({ slots: 3, cap: 99, cards: 3 });
  await Promise.all([w.tick(), w.tick()]);
  await w.tick();
  expect(w.started.toSorted()).toEqual(["MOX-1", "MOX-2", "MOX-3"]);
  expect(w.engineers()).toEqual(["eng:MOX-1", "eng:MOX-2", "eng:MOX-3"]);
  expect(once(w.started)).toBe(true);
  // A later pass finds no free slot and starts nothing.
  await w.tick();
  expect(w.started).toHaveLength(3);
});

for (const slots of [6, 10]) {
  test(`${slots} slots: openings fill to the worker limit and a lowered limit holds new starts`, async () => {
    const limit = slots - 1;
    const w = await world({ slots, cap: limit, cards: slots + 2 });
    await w.tick();
    await w.tick();
    expect(w.started).toHaveLength(limit);
    expect(once(w.started)).toBe(true);
    expect(w.engineers()).toHaveLength(limit);
    // Below occupancy: the running sessions stay and no new start appears.
    w.setCap(2);
    await w.tick();
    expect(w.started).toHaveLength(limit);
    // Back above occupancy: the free opening fills, never past the limit.
    w.setCap(slots);
    await w.tick();
    expect(w.started).toHaveLength(slots);
    expect(once(w.started)).toBe(true);
  });
}

test("allowance for one: a start pending past its deadline, a competing pass, a retry and a restart start one card", async () => {
  const w = await world({
    slots: 4,
    cap: 99,
    cards: 3,
    lostReplies: 1,
    maxEngineers: 1,
    holdFirstStart: true,
  });
  const first = w.tick();
  await w.inFlight;
  // The competing pass runs while the first admission is still pending.
  await w.tick();
  expect(w.started).toHaveLength(0);
  w.open();
  await first;
  await w.tick();
  await w.tick();
  expect(w.started).toHaveLength(1);
});

test("an unreadable allowance starts nothing and records its reason", async () => {
  const w = await world({ slots: 3, cap: 99, cards: 2, dayUsd: 5 });
  // A price table that cannot be read makes the day's spend unknown.
  mkdirSync(join(w.home, ".devd"), { recursive: true });
  writeFileSync(join(w.home, ".devd", "prices.json"), "{not json");
  await w.tick();
  expect(w.started).toEqual([]);
  expect(
    w
      .events("tick.deferral")
      .map((e) => String(e.error))
      .join("\n"),
  ).toContain("allowance unknown");
});
