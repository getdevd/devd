/** A stop that stays unmet, unreadable or held past tick.escalate_minutes opens one blocker. */

import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { describeConfigError, loadConfig } from "../../../src/core/config.ts";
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
  const kinds = (kind: string) => store.eventsOfKind(kind);
  const stops = () => kinds("tick.wait-stop");
  /** The resumes of the session that carry the id of a stop. */
  const resumesOf = (stop: number) => kinds("session.resume").filter((e) => e.data.stop === stop);
  return { store, clock, runner, ctx, pass, kinds, stops, resumesOf, dir };
}

type World = ReturnType<typeof world>;

async function stopped(w: World, until: string, minutes: number | null = null) {
  w.store.setWait(ID, "waiting for the thing", minutes, until);
  await w.pass();
  expect(w.runner.stops).toEqual([ID]);
  const [stop] = w.stops();
  if (stop === undefined) throw new Error("no stop written");
  return stop;
}

const blockers = (w: World) => w.store.listBlockers({ all: true });
const ask = (w: World, to = "tl:p") =>
  w.store.addMessage({ kind: "session-ask", type: "ask", from: ID, to, text: "which way?" });

const KINDS: { kind: string; until: (w: World) => string; actor: RegExp; action: RegExp }[] = [
  {
    kind: "command",
    until: () => "command:verify",
    actor: /the Engineer/,
    action: /finish or abandon/,
  },
  {
    kind: "dependency",
    until: () => "dependency:B-2",
    actor: /TL of p/,
    action: /finish or drop the dependency/,
  },
  {
    kind: "deploy",
    until: () => `deploy:p@${COMMIT}`,
    actor: /TL of p/,
    action: /ship the commit/,
  },
  { kind: "reply", until: (w) => `reply:${ask(w, "em")}`, actor: /em must/, action: /answer ask/ },
  { kind: "need", until: () => "need:7", actor: /the owner/, action: /meet the need/ },
];

describe("an unmet stop escalates once at the deadline", () => {
  for (const c of KINDS)
    test(c.kind, async () => {
      const w = world({ tracker: c.kind === "dependency" });
      // The command is in flight, so it is unmet, not unreadable.
      if (c.kind === "command")
        w.store.appendEvent("command.started", {
          card: "A-1",
          command: "verify",
          pid: process.pid,
          host: hostname(),
        });
      const until = c.until(w);
      const stop = await stopped(w, until);
      await w.pass(239);
      expect(blockers(w)).toEqual([]);
      await w.pass(2);
      const [b] = blockers(w);
      expect(blockers(w)).toHaveLength(1);
      expect(b?.cause).toBe(`stop-overdue.${stop.id}`);
      expect(b?.detail).toContain(until);
      expect(b?.detail).toMatch(c.actor);
      expect(b?.detail).toMatch(c.action);
      expect(b?.remedy_kind).toBe("self");
      for (let i = 0; i < 10; i++) await w.pass();
      expect(blockers(w)).toHaveLength(1);
      expect(openWaitStops(w.ctx).size).toBe(1);
    });
});

describe("unreadable, held and resumed stops", () => {
  test("an unreadable condition writes nothing at 15 minutes and one blocker at 241", async () => {
    const w = world();
    const stop = await stopped(w, "dependency:B-2");
    await w.pass(15);
    expect(blockers(w)).toEqual([]);
    await w.pass(226);
    expect(blockers(w)).toHaveLength(1);
    expect(blockers(w)[0]?.cause).toBe(`stop-overdue.${stop.id}`);
    expect(blockers(w)[0]?.detail).toContain("unreadable");
    expect(w.kinds("tick.stop-unreadable")).toEqual([]);
    expect(w.kinds("tick.stop-blocked")).toEqual([]);
  });

  test("a satisfied stop held by parked names the hold", async () => {
    const w = world();
    const id = ask(w);
    const stop = await stopped(w, `reply:${id}`);
    w.store.appendEvent("card.parked", {
      card: "A-1",
      project: "p",
      reason: "operator",
      by: "owner",
      until: null,
    });
    w.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "tl:p",
      to: ID,
      text: "left",
      reply_to: id,
    });
    await w.pass(240);
    expect(blockers(w)).toEqual([]);
    await w.pass();
    expect(blockers(w)).toHaveLength(1);
    expect(blockers(w)[0]?.cause).toBe(`stop-overdue.${stop.id}`);
    expect(blockers(w)[0]?.detail).toMatch(/held \(parked\)/);
    expect(w.runner.resumes).toEqual([]);
    expect(w.kinds("session.resume")).toEqual([]);
    expect(w.kinds("card.done")).toEqual([]);
  });

  test("an unanswered stop of a parked card escalates once, and a dependency one too", async () => {
    for (const until of [(w: World) => `reply:${ask(w)}`, () => "dependency:B-2"]) {
      const w = world();
      await stopped(w, until(w));
      w.store.appendEvent("card.parked", {
        card: "A-1",
        project: "p",
        reason: "operator",
        by: "owner",
        until: null,
      });
      await w.pass(239);
      expect(blockers(w)).toEqual([]);
      await w.pass(2);
      await w.pass();
      expect(blockers(w)).toHaveLength(1);
      expect(w.runner.resumes).toEqual([]);
    }
  });

  test("a parked card's dependency stop names the real reading", async () => {
    for (const tracker of [true, false]) {
      const w = world({ tracker });
      await stopped(w, "dependency:B-2");
      w.store.appendEvent("card.parked", {
        card: "A-1",
        project: "p",
        reason: "operator",
        by: "owner",
        until: null,
      });
      await w.pass(242);
      expect(blockers(w)).toHaveLength(1);
      const detail = blockers(w)[0]?.detail ?? "";
      if (tracker) expect(detail).toMatch(/is unmet.*finish or drop the dependency/);
      else expect(detail).toMatch(/is unreadable \(no tracker/);
      expect(detail).not.toContain("held");
    }
  });

  test("a stop that resumes at 200 minutes writes nothing", async () => {
    const w = world();
    const id = ask(w);
    await stopped(w, `reply:${id}`);
    await w.pass(199);
    w.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "tl:p",
      to: ID,
      text: "left",
      reply_to: id,
    });
    await w.pass();
    for (let i = 0; i < 3; i++) await w.pass(60);
    expect(w.runner.resumes).toEqual([ID]);
    expect(blockers(w)).toEqual([]);
  });

  test("a satisfied, ungated stop first read at 241 minutes resumes and writes nothing", async () => {
    const w = world();
    const id = ask(w);
    await stopped(w, `reply:${id}`);
    w.store.appendEvent("tick.test-pause", {});
    w.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "tl:p",
      to: ID,
      text: "left",
      reply_to: id,
    });
    w.clock.advance(241 * MIN);
    await w.pass(0);
    expect(w.runner.resumes).toEqual([ID]);
    expect(blockers(w)).toEqual([]);
  });

  test("a stop with until at 100 minutes that resumes at 100 writes nothing", async () => {
    const w = world();
    await stopped(w, "reply:1", 100);
    await w.pass(98);
    await w.pass(2);
    for (let i = 0; i < 3; i++) await w.pass(60);
    expect(w.runner.resumes).toEqual([ID]);
    expect(blockers(w)).toEqual([]);
  });
});

describe("close, authority and source", () => {
  test("the blocker closes once the stop is resumed and is not reopened", async () => {
    const w = world();
    const id = ask(w);
    await stopped(w, `reply:${id}`);
    await w.pass(241);
    expect(blockers(w)).toHaveLength(1);
    expect(blockers(w)[0]?.state).toBe("open");
    expect(w.kinds("session.resume")).toEqual([]);
    w.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "tl:p",
      to: ID,
      text: "left",
      reply_to: id,
    });
    await w.pass();
    await w.pass();
    await w.pass();
    expect(blockers(w)).toHaveLength(1);
    expect(blockers(w)[0]?.state).toBe("closed");
    await w.pass(300);
    await w.pass();
    expect(blockers(w)).toHaveLength(1);
  });

  test("a newer session of the card closes the blocker", async () => {
    const w = world();
    const id = ask(w);
    await stopped(w, `reply:${id}`);
    await w.pass(241);
    expect(blockers(w)[0]?.state).toBe("open");
    insertOpen(w.store, {
      session_id: "00000000-0000-4000-8000-0000000000e2",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h2",
      cwd: w.dir,
      status: "running",
      started_at: 2_000,
    });
    await w.pass();
    expect(blockers(w)[0]?.state).toBe("closed");
    await w.pass();
    expect(blockers(w)).toHaveLength(1);
  });

  test("an escalation parks and changes nothing, and no step writes remedy none", async () => {
    const w = world();
    await stopped(w, `reply:${ask(w)}`);
    await w.pass(241);
    expect(blockers(w)).toHaveLength(1);
    expect(w.kinds("card.parked")).toEqual([]);
    expect(w.kinds("card.done")).toEqual([]);
    expect(w.kinds("session.resume")).toEqual([]);
    const source = readFileSync("src/tick/resume-cleared.ts", "utf8");
    expect(source).not.toMatch(/kind:\s*"none"/);
    expect(source).not.toContain("tick.stop-unreadable");
    expect(source).not.toContain("tick.stop-blocked");
  });
});

describe("tick.escalate_minutes", () => {
  test("5 moves the deadline to 5 minutes", async () => {
    const w = world({ escalate: 5 });
    await stopped(w, `reply:${ask(w)}`);
    await w.pass(4);
    expect(blockers(w)).toEqual([]);
    await w.pass(2);
    expect(blockers(w)).toHaveLength(1);
  });

  test("a value that is not a positive integer is refused with the key name", () => {
    for (const bad of [0, -1, 1.5, "5", true]) {
      const path = join(tempDir(), "config.json");
      writeFileSync(path, JSON.stringify({ tick: { escalate_minutes: bad } }));
      const r = loadConfig(path);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(describeConfigError(r.error)).toContain("tick.escalate_minutes");
    }
  });
});
