import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { FakeTransport } from "../../helpers/fake-transport.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { roomyWorker } from "../../helpers/roomy-worker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const ROW = {
  project: "p",
  card_id: "A-1",
  machine: "hq",
  state: "running",
  attention: "quiet",
  idle_s: 400,
  tool_running: false,
};
const connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

type Setup = {
  projects: string[];
  list?: string;
  failTracker?: string[];
  failStates?: string[];
  tick?: Record<string, number>;
};

async function tick(setup: Setup): Promise<{ code: number; err: string[]; kinds: string[] }> {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const config = {
    claude_model: "claude-opus-5-5",
    machines: { hq: { slots: 4 } },
    connections: Object.fromEntries(setup.projects.map((p) => [`c${p}`, connection])),
    projects: Object.fromEntries(
      setup.projects.map((p) => [p, { repo: `/repo/${p}`, connection: `c${p}` }]),
    ),
    ...(setup.tick === undefined ? {} : { tick: setup.tick }),
    watchdog: { minutes: 0, idle_minutes: 0 },
  };
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const clock = new FakeClock(NOW);
  const fakes = Object.fromEntries(setup.projects.map((p) => [`c${p}`, new FakeTracker(STATES)]));
  for (const p of setup.failTracker ?? []) {
    const fake = fakes[`c${p}`];
    if (fake) fake.failWith = { kind: "request-failed", detail: `tracker ${p} down` };
  }
  for (const p of setup.failStates ?? []) fakes[`c${p}`]?.failOps.add("states");
  if (setup.tick !== undefined) for (const f of Object.values(fakes)) f.put("A-1", "In Progress");
  const { factory } = fakeFactory(fakes);
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  if (setup.list !== undefined) runner.onMachine = setup.list;
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const live = addLiveTl(opened.value, setup.projects, NOW);
  for (const id of live.status_.keys()) {
    runner.statusOf.set(id, ok("running"));
    runner.panes.set(id, "live");
  }
  opened.value.close();
  Object.assign(runner, { probeLive: async () => ok(true) });
  const err: string[] = [];
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key" },
    cwd: "/nonexistent",
    out: () => {},
    err: (s) => err.push(s),
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    transport: new FakeTransport([]),
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ rows: setup.tick === undefined ? [] : [ROW] }),
            stderr: "",
          };
        },
        worker: roomyWorker,
      },
    },
  };
  const code = await main(["tick"], deps);
  const after = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!after.ok) throw new Error(after.error.kind);
  const kinds = after.value.eventsOfKind("tick.error", "tick.deferral").map((e) => e.kind);
  after.value.close();
  return {
    code,
    kinds,
    err: err
      .join("")
      .split("\n")
      .filter((l) => l !== ""),
  };
}

test("a failed session list prints one orphan line and exits 1", async () => {
  const r = await tick({ projects: ["p"], list: "no list here" });
  expect(r.code).toBe(1);
  expect(r.err).toHaveLength(1);
  expect(r.err[0]?.startsWith("devd tick: orphan")).toBe(true);
  expect(r.err[0]).toContain("no list here");
});

test("a tick with no error exits 0 and prints nothing", async () => {
  const r = await tick({ projects: ["p"] });
  expect(r.code).toBe(0);
  expect(r.err).toEqual([]);
});

test("8 errors print 5 lines and the number 3", async () => {
  const r = await tick({ projects: ["a", "b", "c", "d"], failStates: ["a", "b", "c", "d"] });
  expect(r.code).toBe(1);
  expect(r.err).toHaveLength(6);
  expect(r.err[5]).toContain("3");
  expect(r.err.slice(0, 5).every((l) => l.startsWith("devd tick: card "))).toBe(true);
});

test("1 orphan error, 3 and 3 in two projects, a clean third: first 5 in order, then 2", async () => {
  const r = await tick({
    projects: ["a", "b", "c"],
    list: "no list here",
    failTracker: ["a", "b"],
  });
  expect(r.code).toBe(1);
  expect(r.err).toHaveLength(6);
  expect(r.err[0]).toStartWith("devd tick: orphan");
  expect(r.err.slice(1, 4).every((l) => l.includes(" a: "))).toBe(true);
  expect(r.err[4]).toContain(" b: ");
  expect(r.err[5]).toContain("2");
});

test("a tick with only a deferral exits 0 and prints nothing", async () => {
  const r = await tick({ projects: ["p"], tick: { tracker_reserve_ms: 100000000 } });
  expect(r.kinds).toContain("tick.deferral");
  expect(r.kinds).not.toContain("tick.error");
  expect(r.code).toBe(0);
  expect(r.err).toEqual([]);
});
