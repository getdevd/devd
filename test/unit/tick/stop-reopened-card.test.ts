/** The wait of an Engineer ends by the card state that `readCardState` reads, not by the landing commit alone. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { openWaitStops } from "../../../src/tick/open-wait.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000e1";
const T0 = 1_800_000_000_000;
const MIN = 60_000;
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

/** One running Engineer of card A-1; `pass` runs the rules of the project p once, a minute later. */
function world(
  opts: {
    version?: () => string;
    runner?: StubRunner;
    afterWake?: (w: { store: Store }) => void;
    rows?: object[];
    escalate?: number;
    tracker?: boolean;
    verifier?: boolean;
  } = {},
) {
  const dir = tempDir("devd-level-");
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".devd"), { recursive: true });
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["true"],
      test: ["true"],
      test_report: "junit.xml",
      pmv_environment: { name: "local", base_url: "http://127.0.0.1:9", version_path: "/version" },
    }),
  );
  const configPath = join(dir, "config.json");
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-prog", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  fake.put("B-2", "In Progress");
  const connection = {
    kind: "linear",
    workspace: "w",
    team: "B",
    api_key_env: "K",
    states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
  };
  writeFileSync(
    configPath,
    JSON.stringify({
      projects: {
        p: { repo, ...(opts.tracker === true ? { connection: "c" } : {}) },
      },
      ...(opts.tracker === true ? { connections: { c: connection } } : {}),
    }),
  );
  const loaded = loadConfig(configPath);
  if (!loaded.ok) throw new Error("config");
  if (opts.escalate !== undefined) loaded.value.tick = { escalate_minutes: opts.escalate };
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = opts.runner ?? new StubRunner();
  insertOpen(store, {
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    ...(opts.verifier === true ? { verifier: true } : {}),
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: ID,
    cwd: dir,
    status: "running",
    started_at: 1_000,
  });
  runner.status_.set(ID, "running");
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const ctx: TickCtx = {
    config: loaded.value,
    tracker:
      opts.tracker === true
        ? fakeFactory({ c: fake }).factory
        : () => {
            throw new Error("no tracker");
          },
    unlocked: async (body) => {
      const done = await body();
      opts.afterWake?.({ store });
      return done;
    },
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { K: "k" },
    seams: {
      scan: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ rows: opts.rows ?? [] }),
        stderr: "",
      }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
      httpGet: async () => ({ status: 200, body: opts.version?.() ?? "no commit here" }),
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const pass = async (minutes = 1) => {
    clock.advance(minutes * MIN);
    await produceRules("p", ctx);
  };

  return { store, clock, runner, ctx, pass, dir };
}
type World = ReturnType<typeof world>;

const closedEvents = (w: World) => w.store.eventsOfKind("tick.stop-closed");

/** Moves the card through `stages` from its stored stage. */
function moveThrough(w: World, ...stages: ("done" | "todo" | "in_review" | "in_progress")[]) {
  for (const to of stages) w.store.setCardStage("A-1", w.store.cardStage("A-1"), to, "test");
}

/** Stops the Engineer for a reply and answers it; returns the stop event. */
async function stoppedAnswered(w: World) {
  const id = w.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: ID,
    to: "tl:p",
    text: "which way?",
  });
  w.store.setWait(ID, "waiting for the answer", null, `reply:${id}`);
  await w.pass();
  const [stop] = w.store.eventsOfKind("tick.wait-stop");
  if (stop === undefined) throw new Error("no stop");
  w.store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "tl:p",
    to: ID,
    text: "go",
    reply_to: id,
  });
  return stop;
}

describe("the cleared wait of an Engineer whose card landed", () => {
  test("a card that landed, was Done and moved to Todo is resumed and no stop is closed", async () => {
    const w = world();
    await stoppedAnswered(w);
    w.store.recordLanding(CardId.parse("A-1"), COMMIT);
    moveThrough(w, "done", "todo");
    await w.pass();
    expect(w.runner.resumes).toEqual([ID]);
    expect(closedEvents(w)).toEqual([]);
  });

  test("a card that landed and is In Review closes the stop, opens no wait and resumes nothing", async () => {
    const w = world();
    const stop = await stoppedAnswered(w);
    w.store.recordLanding(CardId.parse("A-1"), COMMIT);
    moveThrough(w, "in_review");
    await w.pass();
    expect(closedEvents(w)).toHaveLength(1);
    expect(closedEvents(w)[0]?.data).toMatchObject({ stop: stop.id, reason: "card-landed" });
    expect(openWaitStops(w.ctx).size).toBe(0);
    expect(w.runner.resumes).toEqual([]);
    // A later pass, past the overdue threshold, escalates nothing.
    await w.pass(300);
    expect(w.store.listBlockers({ all: true })).toEqual([]);
    expect(closedEvents(w)).toHaveLength(1);
    expect(w.runner.resumes).toEqual([]);
  });

  test("a landing that a live check sent back keeps its wait open while the card is In Review", async () => {
    const w = world();
    await stoppedAnswered(w);
    w.store.recordLanding(CardId.parse("A-1"), COMMIT);
    moveThrough(w, "in_review");
    w.store.appendEvent("verify.sent-back", { card: "A-1", commit: COMMIT, round: 1 });
    // In Review alone reads as landed: only the send-back keeps the wait from being closed.
    await w.pass();
    expect(closedEvents(w)).toEqual([]);
    expect(openWaitStops(w.ctx).size).toBe(1);
  });

  test("a landing that a live check sent back is resumed once the card is In Progress", async () => {
    const w = world();
    await stoppedAnswered(w);
    w.store.recordLanding(CardId.parse("A-1"), COMMIT);
    moveThrough(w, "in_review");
    w.store.appendEvent("verify.sent-back", { card: "A-1", commit: COMMIT, round: 1 });
    moveThrough(w, "in_progress");
    await w.pass();
    expect(w.runner.resumes).toEqual([ID]);
    expect(closedEvents(w)).toEqual([]);
  });
});
