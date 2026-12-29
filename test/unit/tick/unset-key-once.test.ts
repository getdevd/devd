import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { passProjects } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

const conn = (key: string): Connection => ({
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: key,
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
});

const BOTH: Config = {
  connections: { acmeco: conn("ACMECO_KEY"), other: conn("OTHER_KEY") },
  projects: { a: { repo: "/a", connection: "acmeco" }, b: { repo: "/b", connection: "other" } },
};

function rig() {
  const clock = new FakeClock(1_800_000_000_000);
  const dir = tempDir();
  const dbPath = join(dir, "devd.db");
  let store = open(dbPath, clock);
  const fakes = { acmeco: new FakeTracker(STATES), other: new FakeTracker(STATES) };
  const { factory } = fakeFactory(fakes);
  let config = BOTH;
  let env: Record<string, string | undefined> = {};
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const ctxOf = (): TickCtx => {
    const life = { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir };
    return {
      config,
      env,
      tracker: factory,
      store,
      unlocked: (body) => body(),
      lockLost: null,
      life,
      version: "0",
      seams: {
        scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }),
        raiseCap: never,
        spawn: never,
        worker: { live: never, stopUnit: never },
      },
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      escalation: { to: [], afterTicks: 3, noticesPerHour: 1000 },
      tally: newTally(),
      resumed: { landed: false },
      failed: false,
    };
  };
  const pass = (project: string) => tickProject(project, ctxOf(), produceRules);
  const passAll = () => passProjects(ctxOf(), config, new TickCalls(clock));
  return {
    fakes,
    pass,
    passAll,
    append: (kind: string, data: Record<string, string | null>) => {
      store.appendEvent(kind, data);
    },
    errors: () => store.eventsOfKind("tick.error"),
    setConfig: (c: Config) => {
      config = c;
    },
    setEnv: (e: Record<string, string | undefined>) => {
      env = e;
    },
    restart: () => {
      store.close();
      store = open(dbPath, clock);
    },
  };
}

function open(path: string, clock: FakeClock): Store {
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

describe("an unset connection key in the tick", () => {
  test("is reported once in three passes, naming the connection and variable", async () => {
    const r = rig();
    for (let i = 0; i < 3; i++) await r.pass("a");
    expect(r.errors().map((e) => e.data.error)).toEqual([
      'connection "acmeco": the API key variable ACMECO_KEY is not set',
    ]);
    expect(r.fakes.acmeco.calls).toHaveLength(0);
  });

  test("is polled and not reported once the variable is set", async () => {
    const r = rig();
    await r.pass("a");
    expect(r.fakes.acmeco.calls).toHaveLength(0);
    r.setEnv({ ACMECO_KEY: "k" });
    await r.pass("a");
    expect(r.fakes.acmeco.calls.length).toBeGreaterThan(0);
    expect(r.errors()).toHaveLength(1);
  });

  test("a set variable is polled on every pass", async () => {
    const r = rig();
    r.setEnv({ ACMECO_KEY: "k" });
    await r.pass("a");
    const first = r.fakes.acmeco.calls.length;
    await r.pass("a");
    expect(first).toBeGreaterThan(0);
    expect(r.fakes.acmeco.calls.length).toBeGreaterThan(first);
    expect(r.errors()).toHaveLength(0);
  });

  test("unset, set, unset reports twice", async () => {
    const r = rig();
    await r.pass("a");
    r.setEnv({ ACMECO_KEY: "k" });
    await r.pass("a");
    r.setEnv({});
    await r.pass("a");
    await r.pass("a");
    expect(r.errors()).toHaveLength(2);
  });

  test("a removed and re-added connection reports again", async () => {
    const r = rig();
    r.setEnv({ OTHER_KEY: "k" });
    await r.pass("a");
    r.setConfig({
      connections: { other: conn("OTHER_KEY") },
      projects: { b: { repo: "/b", connection: "other" } },
    });
    await r.pass("b");
    r.setConfig(BOTH);
    await r.pass("a");
    await r.pass("a");
    expect(r.errors()).toHaveLength(2);
  });

  test("does not stop another connection from being polled in the same pass", async () => {
    const r = rig();
    r.setEnv({ OTHER_KEY: "k" });
    await r.passAll();
    expect(r.errors().map((e) => e.data.error)).toEqual([
      'connection "acmeco": the API key variable ACMECO_KEY is not set',
    ]);
    expect(r.fakes.other.calls.length).toBeGreaterThan(0);
    expect(r.fakes.acmeco.calls).toHaveLength(0);
  });

  test("a renamed variable that is also unset stays in the same episode", async () => {
    const r = rig();
    await r.pass("a");
    r.setConfig({ ...BOTH, connections: { ...BOTH.connections, acmeco: conn("NEW_KEY") } });
    await r.pass("a");
    expect(r.errors()).toHaveLength(1);
  });

  test("a renamed variable that is set ends the episode", async () => {
    const r = rig();
    await r.pass("a");
    r.setConfig({ ...BOTH, connections: { ...BOTH.connections, acmeco: conn("NEW_KEY") } });
    r.setEnv({ NEW_KEY: "k" });
    await r.pass("a");
    r.setConfig(BOTH);
    r.setEnv({});
    await r.pass("a");
    expect(r.errors()).toHaveLength(2);
  });

  test("an earlier report without a connection field keeps the episode open", async () => {
    const r = rig();
    r.append("tick.error", {
      project: "a",
      card: null,
      stage: "card",
      error: 'connection "acmeco": the API key variable ACMECO_KEY is not set',
    });
    await r.pass("a");
    expect(r.errors()).toHaveLength(1);
    r.setEnv({ ACMECO_KEY: "k" });
    await r.pass("a");
    r.setEnv({});
    await r.pass("a");
    expect(r.errors()).toHaveLength(2);
  });

  test("is not reported again after a restart while the episode is open", async () => {
    const r = rig();
    await r.pass("a");
    r.restart();
    await r.pass("a");
    expect(r.errors()).toHaveLength(1);
  });
});
