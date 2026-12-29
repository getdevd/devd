/** An exit of an Engineer keeps its typed wait as one stop record, which the level step resumes. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { openWaitStops } from "../../../src/tick/open-wait.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { stopWaiting } from "../../../src/tick/wait-stop.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000e1";
const T0 = 1_800_000_000_000;
const MIN = 60_000;

/** One running Engineer of card A-1; `pass` runs the rules of the project p once, a minute later. */
function world(
  opts: {
    version?: () => string;
    runner?: StubRunner;
    afterWake?: (w: { store: Store }) => void;
    rows?: object[];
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
  writeFileSync(configPath, JSON.stringify({ projects: { p: { repo } } }));
  const loaded = loadConfig(configPath);
  if (!loaded.ok) throw new Error("config");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = opts.runner ?? new StubRunner();
  insertOpen(store, {
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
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
    tracker: () => {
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
    env: {},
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
  const kinds = (kind: string) => store.eventsOfKind(kind);
  const stops = () => kinds("tick.wait-stop");
  /** The resumes of the session that carry the id of a stop. */
  const resumesOf = (stop: number) => kinds("session.resume").filter((e) => e.data.stop === stop);
  return { store, clock, runner, ctx, pass, kinds, stops, resumesOf, dir };
}

type World = ReturnType<typeof world>;

const ask = (w: World) =>
  w.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: ID,
    to: "tl:p",
    text: "which way?",
  });
const answer = (w: World, id: number) =>
  w.store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "tl:p",
    to: ID,
    text: "left",
    reply_to: id,
  });

const exits: { name: string; end: (w: World) => void }[] = [
  { name: "a stop by the TL", end: (w) => w.store.recordSessionExit(ID, "stop", "tl:p") },
  { name: "the wall-time end", end: (w) => w.store.recordSessionExit(ID, "wall-time") },
  { name: "a null-reason exit", end: (w) => w.store.recordSessionExit(ID, null) },
];

for (const e of exits)
  test(`${e.name} keeps the typed wait, and the answer resumes it once`, async () => {
    const w = world();
    const id = ask(w);
    w.store.setWait(ID, "which way", 60, `reply:${id}`);
    const row = w.store.getSession(ID);
    e.end(w);
    expect(w.stops()).toHaveLength(1);
    expect(w.stops()[0]?.data).toMatchObject({
      session: ID,
      rule: "exit",
      condition: { kind: "reply", ref: String(id) },
      until: (row?.wait_started_at ?? 0) + 60 * MIN,
      started: row?.wait_started_at,
    });
    // A second exit report and a pass of the wait rule add no second record.
    w.store.recordSessionExit(ID, null);
    await stopWaiting(w.ctx, "p");
    expect(w.stops()).toHaveLength(1);
    const stop = w.stops()[0];
    expect(openWaitStops(w.ctx).get(ID)?.exited).toBe(true);
    answer(w, id);
    await w.pass();
    await w.pass();
    expect(w.resumesOf(stop?.id ?? 0)).toHaveLength(1);
  });

test("a declaration that stopWaiting recorded before the exit gets no second record", async () => {
  const w = world();
  const id = ask(w);
  w.store.setWait(ID, "which way", 60, `reply:${id}`);
  await w.pass();
  expect(w.stops().map((e) => e.data.rule)).toEqual(["waiting"]);
  w.store.recordSessionExit(ID, null);
  expect(w.stops()).toHaveLength(1);
});

test("a parked card is held, not resumed", async () => {
  const w = world();
  const id = ask(w);
  w.store.setWait(ID, "which way", 60, `reply:${id}`);
  w.store.recordSessionExit(ID, "stop", "tl:p");
  w.store.appendEvent("card.parked", {
    card: "A-1",
    project: "p",
    reason: "operator",
    by: "owner",
    until: null,
  });
  answer(w, id);
  await w.pass();
  await w.pass();
  expect(w.kinds("session.resume")).toEqual([]);
  expect(w.kinds("tick.resume-held").map((e) => e.data.why)).toEqual(["parked"]);
});

test("a Done card, a note and a verifier write no record of rule exit", () => {
  const done = world();
  done.store.setWait(ID, "x", 60, "command:verify");
  done.store.appendEvent("card.done", { card: "A-1" });
  done.store.recordSessionExit(ID, "stop");
  expect(done.stops()).toEqual([]);

  const note = world();
  note.store.setWait(ID, "just a note", null);
  note.store.recordSessionExit(ID, "stop");
  expect(note.stops()).toEqual([]);

  const v = world();
  const vid = "00000000-0000-4000-8000-0000000000f1";
  insertOpen(v.store, {
    session_id: vid,
    name: "ver:A-1",
    role: "engineer",
    verifier: true,
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: vid,
    cwd: v.dir,
    status: "running",
    started_at: 1_000,
  });
  v.store.setWait(vid, "x", 60, "command:verify");
  v.store.recordSessionExit(vid, "stop");
  expect(v.stops().map((e) => e.data.rule)).toEqual(["waiting"]);
});

test("an exit with rule waiting writes only the intent; openWaitStops reads each rule", async () => {
  const w = world();
  w.store.setWait(ID, "x", 60, "command:verify");
  await w.pass();
  expect(w.stops().map((e) => e.data.rule)).toEqual(["waiting"]);
  expect(openWaitStops(w.ctx).get(ID)?.exited).toBe(true);

  // A waiting stop counts as exited by any later exit of the session, whatever its rule.
  const other = world();
  other.store.appendEvent("tick.wait-stop", {
    session: ID,
    card: "A-1",
    project: "p",
    until: null,
    reason: "x",
    started: 5,
    rule: "waiting",
  });
  other.store.recordSessionExit(ID, "stop", "tl:p");
  expect(openWaitStops(other.ctx).get(ID)?.exited).toBe(true);
});
