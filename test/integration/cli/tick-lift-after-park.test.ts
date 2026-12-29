/** A real tick pass lifts a park whose `--after` card is Done, and no other park. It names that card, and a park on no card is refused. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { activeParks } from "../../../src/tick/park.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { FakeTransport } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const CONFIG = {
  claude_model: "claude-opus-5-5",
  machines: { hq: { slots: 4 } },
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p: { repo: "/repo/p", connection: "c" } },
};

async function run(after: string | null, finish: boolean) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  const clock = new FakeClock(NOW);
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "Todo");
  tracker.put("A-2", "Todo");
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  const { factory } = fakeFactory({ c: tracker });
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key" },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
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
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
        spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      },
    },
  };
  const parked = await main(
    [
      "card",
      "park",
      "A-1",
      "--reason",
      "test",
      "--project",
      "p",
      ...(after === null ? [] : ["--after", after]),
    ],
    deps,
  );
  expect(parked).toBe(0);
  const read = <T>(body: (st: Store) => T): T => {
    const st = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!st.ok) throw new Error(st.error.kind);
    try {
      return body(st.value);
    } finally {
      st.value.close();
    }
  };
  const isParked = () => read((st) => activeParks(st, "p").has("A-1"));
  const before = isParked();
  // The named card is finished after the park was set, as in the real case.
  if (finish) tracker.put("A-2", "Done");
  expect(await main(["tick"], deps)).toBe(0);
  const unparks = read((st) =>
    st
      .eventsOfKind("card.unparked")
      .filter((e) => e.data.card === "A-1")
      .map((e) => e.data.by),
  );
  return { before, after: isParked(), unparks };
}

test("the tick lifts a park once its after card is Done", async () => {
  expect(await run("A-2", true)).toEqual({ before: true, after: false, unparks: ["tick"] });
});

test("the tick keeps a park while its after card is open", async () => {
  expect(await run("A-2", false)).toEqual({ before: true, after: true, unparks: [] });
});

test("the tick keeps a park that names no after card", async () => {
  expect(await run(null, true)).toEqual({ before: true, after: true, unparks: [] });
});

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  const clock = new FakeClock(NOW);
  const tracker = new FakeTracker(STATES);
  for (const id of ["A-1", "A-2", "A-3", "A-4"]) tracker.put(id, "Todo");
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  const { factory } = fakeFactory({ c: tracker });
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key" },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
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
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
        spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      },
    },
  };
  const read = <T>(body: (st: Store) => T): T => {
    const st = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!st.ok) throw new Error(st.error.kind);
    try {
      return body(st.value);
    } finally {
      st.value.close();
    }
  };
  const park = (card: string, after: string) =>
    main(["card", "park", card, "--reason", "t", "--project", "p", "--after", after], deps);
  const parked = () => read((st) => [...activeParks(st, "p").keys()].sort());
  return { deps, tracker, park, parked, read };
}

test("a lift names the card it waited for, and a park waits for its own card only", async () => {
  const t = setup();
  expect(await t.park("A-1", "A-3")).toBe(0);
  expect(await t.park("A-2", "A-4")).toBe(0);
  t.tracker.put("A-3", "Done");
  expect(await main(["tick"], t.deps)).toBe(0);
  expect(t.parked()).toEqual(["A-2"]);
  const lifts = t.read((st) =>
    st.eventsOfKind("card.unparked").map((e) => [e.data.card, e.data.after]),
  );
  expect(lifts).toEqual([["A-1", "A-3"]]);
  t.tracker.put("A-4", "Done");
  expect(await main(["tick"], t.deps)).toBe(0);
  expect(t.parked()).toEqual([]);
});

test("a park whose condition names no card is refused and parks nothing", async () => {
  const t = setup();
  expect(await t.park("A-1", "A-99")).not.toBe(0);
  expect(await t.park("A-1", "A-1")).not.toBe(0);
  expect(await t.park("A-1", "nonsense")).not.toBe(0);
  expect(t.parked()).toEqual([]);
});
