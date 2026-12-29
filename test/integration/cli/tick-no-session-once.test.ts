import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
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
const COMMIT = "a".repeat(40);
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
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

test("five real ticks write one error for a landed card with no Engineer session", async () => {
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
  fake.put("A-1", "In Review");
  const { factory } = fakeFactory({ c: fake });
  passTodoCards(fake, db);
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  db((store) => {
    const live = addLiveTl(store, ["p"], NOW);
    for (const id of live.status_.keys()) {
      runner.statusOf.set(id, ok("running"));
      runner.panes.set(id, "live");
    }
    store.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "c",
      title: "T",
      description:
        "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\nC2 | kind: post-merge | assert: Main.\n",
      saved_at: 1,
    });
    const id = CardId.parse("A-1");
    store.recordMerge({ card_id: id, repo: "/repo/p", merge_time: NOW - 1, card_class: "1-3" });
    store.appendEvent("card.landed", {
      card: "A-1",
      connection: "c",
      seq: 1,
      commit: COMMIT,
      repos: [],
    });
    store.recordLanding(id, COMMIT);
    store.recordPmvVerdict(
      {
        card_id: id,
        commit_sha: COMMIT,
        verdict: "FAIL",
        criteria: JSON.stringify([{ n: 2, verdict: "FAIL", evidence: "no" }]),
      },
      USAGE,
    );
  });
  Object.assign(runner, { probeLive: async () => ok(true) });
  let out = "";
  const run = async (argv: string[]) => {
    out = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, K: "key" },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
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
          worker: roomyWorker,
        },
      },
    };
    return main(argv, deps);
  };
  const counts: number[] = [];
  const evaluated: boolean[] = [];
  for (let i = 0; i < 5; i++) {
    await run(["tick"]);
    clock.advance(1000);
    await run(["events", "--kind", "tick.error", "--since", "1h", "--json"]);
    counts.push(out.split("\n").filter((l) => l.includes("A-1")).length);
    // The card was evaluated this pass: the tick wrote its error (pass 1) or a note for the card
    // (later passes), and no pass paused the tick.
    evaluated.push(
      db(
        (s) =>
          s.eventsOfKind("tick.error", "tick.deferral").filter((e) => e.data.card === "A-1")
            .length ===
            i + 1 && s.eventsOfKind("tick.paused").length === 0,
      ),
    );
  }
  expect(counts).toEqual([1, 1, 1, 1, 1]);
  expect(evaluated).toEqual([true, true, true, true, true]);
});
