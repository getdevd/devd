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
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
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
  watchdog: { minutes: 0, idle_minutes: 0 },
};

test("five real ticks write no error for a canceled card with a leftover scan row", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  const clock = new FakeClock(NOW);
  const db = <T>(body: (s: Store) => T): T => {
    const s = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  const fake = new FakeTracker(STATES);
  fake.put("A-1", "Canceled");
  const { factory } = fakeFactory({ c: fake });
  passTodoCards(fake, db);
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  db((store) => {
    const live = addLiveTl(store, ["p"], NOW);
    for (const id of live.status_.keys()) {
      runner.statusOf.set(id, ok("running"));
      runner.panes.set(id, "live");
    }
  });
  Object.assign(runner, { probeLive: async () => ok(true) });
  const run = async (argv: string[]) => {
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
          scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [ROW] }), stderr: "" }),
          worker: roomyWorker,
        },
      },
    };
    return main(argv, deps);
  };
  for (let i = 0; i < 5; i++) {
    expect(await run(["tick"])).toBe(0);
    clock.advance(1000);
  }
  const errors = db((s) =>
    s.eventsOfKind("tick.error", "tick.deferral").filter((e) => e.data.card === "A-1"),
  );
  expect(errors).toHaveLength(0);
  expect(db((s) => s.eventsOfKind("tick.paused").length)).toBe(0);
});
