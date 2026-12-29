import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import * as tick from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { WorkerClient } from "../../../src/remote/worker.ts";
import * as workers from "../../../src/remote/worker.ts";
import * as lifecycle from "../../../src/sessions/lifecycle.ts";
import * as remoteRunner from "../../../src/sessions/remote-runner.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import * as stalled from "../../../src/sessions/stalled-verify.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T = 100 * 24 * 60 * 60_000;
const SEC = 1000;

afterEach(() => {
  mock.restore();
});

const CONFIG: Config = {
  claude_model: "m",
  machines: {
    hq: { slots: 2 },
    w1: { slots: 2, ssh: { host: "w1.invalid", user: "u", key: "/k" } },
  },
  connections: {
    c1: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "KEY_C1",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "/r/o/one", connection: "c1" } },
};

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
];

const IDS = ["late-1", "late-2", "late-3"];

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  const clock = new FakeClock(T);
  const open = () => {
    const r = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!r.ok) throw new Error(r.error.kind);
    return r.value;
  };
  const read = <R>(f: (s: Store) => R): R => {
    const s = open();
    try {
      return f(s);
    } finally {
      s.close();
    }
  };
  const seed = open();
  seed.setMachinePower({ machine: "w1", state: "running", changed_at: 1, idle_polls: 0 });
  for (const [n, id] of IDS.entries()) {
    seed.insertSession({
      session_id: id,
      name: `eng:L-${n}`,
      role: "engineer",
      card_id: `L-${n}`,
      project: "p1",
      machine: "w1",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: T - 10 * 60_000,
    });
    seed.recordSessionExit(id, null);
    seed.appendEvent("card.done", { card: `L-${n}`, session: id });
    seed.endCard(`L-${n}`, "done");
  }
  seed.close();
  const tracker = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c1: tracker });
  let errText = "";
  let outText = "";
  const deps: CliDeps = {
    clock,
    env: { HOME: home, KEY_C1: "k" },
    cwd: "/nonexistent",
    out: (t) => {
      outText += t;
    },
    err: (t) => {
      errText += t;
    },
    which: (c) => (c === "claude" ? "/bin/claude" : null),
    probe: fakeProbe(),
    tracker: factory,
    reviewer: () => {
      throw new Error("a poll never reaches a reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: gitRunner,
    codeHost: () => {
      throw new Error("a poll never ships");
    },
    readStdin: async () => "",
  };
  return { deps, clock, tracker, read, err: () => errText, out: () => outText };
}

type T = ReturnType<typeof setup>;

const flush = () => new Promise<void>((r) => setImmediate(r));

/** Runs the poll command, moving the fake clock in 1 s steps until it returns. */
async function runPoll(t: T): Promise<number> {
  let code: number | undefined;
  const run = main(["poll"], t.deps).then((c) => {
    code = c;
  });
  for (let i = 0; i < 400 && code === undefined; i++) {
    await flush();
    await flush();
    if (code !== undefined) break;
    t.clock.advance(SEC);
  }
  await run;
  return code ?? -1;
}

/** A worker runner whose stop of `hung` never answers until `answers` is set. */
class Worker extends StubRunner {
  answers = false;
  readonly asked: string[] = [];
  override async stop(s: Parameters<SessionRunner["stop"]>[0]) {
    this.asked.push(s.sessionId);
    if (s.sessionId === IDS[0] && !this.answers) return new Promise<never>(() => {});
    return ok<"stopped">("stopped");
  }
}

function lastLine(text: string): string {
  return text.trimEnd().split("\n").at(-1) ?? "";
}

function stage(t: T, worker: Worker) {
  for (const id of IDS) worker.status_.set(id, "running");
  spyOn(tick, "tickPass").mockImplementation(async () => ({ kind: "ran", failed: false }));
  spyOn(remoteRunner, "runnerFor").mockImplementation(() => worker);
  spyOn(workers, "workerClient").mockImplementation(
    () =>
      new Proxy<WorkerClient>(Object.create(null), {
        get: () => () => new Promise<never>(() => {}),
      }),
  );
  return t;
}

test("a late stop of one session is a warning, the rest are checked and the poll exits 0", async () => {
  const t = setup();
  const worker = new Worker();
  stage(t, worker);
  const after = spyOn(stalled, "tellStalledVerifies");
  const before = t.read((s) => s.listSessions().find((r) => r.session_id === IDS[0]));
  const code = await runPoll(t);
  expect(t.err()).toContain("w1.stop: no answer within 0.5 s");
  expect(t.err().match(/no answer within 0\.5 s/g)).toHaveLength(1);
  expect(code).toBe(0);
  expect(t.err()).not.toContain("devd poll: exit 1:");
  expect(worker.asked).toEqual(IDS);
  expect(after).toHaveBeenCalledTimes(1);
  const stopped = () =>
    t.read((s) => s.eventsOfKind("session.orphan-stopped").map((e) => e.data.session));
  expect(stopped()).toEqual([IDS[1], IDS[2]]);
  const now = t.read((s) => s.listSessions().find((r) => r.session_id === IDS[0]));
  expect(now?.status).toBe(before?.status);
  expect(now?.state).toBe(before?.state);
  // The next poll makes the stop again; this time it answers.
  worker.answers = true;
  expect(await runPoll(t)).toBe(0);
  expect(stopped()).toContain(IDS[0]);
});

test("a poll that fails ends with one line that names each cause", async () => {
  // A project the tracker cannot read.
  const a = setup();
  stage(a, new Worker());
  a.tracker.failWith = { kind: "request-failed", detail: "down" };
  expect(await runPoll(a)).toBe(1);
  const lineA = lastLine(a.err());
  expect(lineA.startsWith("devd poll: exit 1:")).toBe(true);
  expect(lineA).toContain("p1");
  expect(lineA).not.toContain("checkSessions");

  // A session check stage that is cancelled.
  const b = setup();
  stage(b, new Worker());
  spyOn(lifecycle, "refreshSessions").mockImplementation(() => new Promise<never>(() => {}));
  expect(await runPoll(b)).toBe(1);
  const lineB = lastLine(b.err());
  expect(lineB.startsWith("devd poll: exit 1:")).toBe(true);
  expect(lineB).toContain("checkSessions");
  expect(lineB).not.toContain("p1");

  // Both problems in the one line.
  const c = setup();
  stage(c, new Worker());
  spyOn(lifecycle, "refreshSessions").mockImplementation(() => new Promise<never>(() => {}));
  c.tracker.failWith = { kind: "request-failed", detail: "down" };
  expect(await runPoll(c)).toBe(1);
  const lineC = lastLine(c.err());
  expect(lineC).toContain("p1");
  expect(lineC).toContain("checkSessions");
  expect(c.err().match(/devd poll: exit 1:/g)).toHaveLength(1);
});
