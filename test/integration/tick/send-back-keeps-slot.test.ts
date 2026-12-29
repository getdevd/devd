/** A send-back of a FAIL verdict that waits for room keeps its slot from a new start. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const COMMIT = "a".repeat(40);
const sid = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };

/** Two Engineers fill the cap of two; a worker is free; ranked starts are on. Both slots are taken by running Engineers; A-1 landed, failed its live check and has no Engineer running. */
function world() {
  const dir = tempDir();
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
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo, connection: "c" } },
    tick: { auto_spawn: true },
    machines: {
      hq: { slots: 2 },
      w1: { slots: 2, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
    },
    maxEngineers: 2,
    rank: { keys: ["started", "priority", "age"] },
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  passTodoCards(fake, (f) => f(store));
  const runner = new StubRunner();
  const engineer = (n: number, card: string) => {
    const cwd = join(dir, `w${n}`);
    mkdirSync(cwd);
    insertOpen(store, {
      session_id: sid(n),
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: sid(n),
      cwd,
      status: "running",
      started_at: START - 10_000 + n,
    });
    runner.status_.set(sid(n), "running");
  };
  fake.put("A-1", "In Review", "failed live");
  fake.put("B-1", "In Progress", "busy");
  fake.put("B-2", "In Progress", "busy");
  fake.put("T-1", "Todo", "ready");
  engineer(1, "A-1");
  store.recordSessionExit(sid(1), null);
  engineer(2, "B-1");
  engineer(3, "B-2");
  const card = CardId.parse("A-1");
  store.recordMerge({ card_id: card, repo, merge_time: START - 5_000, card_class: "1-3" });
  store.appendEvent("card.landed", {
    card: "A-1",
    connection: "c",
    seq: 1,
    commit: COMMIT,
    repos: [],
  });
  store.recordLanding(card, COMMIT);
  store.recordPmvVerdict(
    {
      card_id: card,
      commit_sha: COMMIT,
      verdict: "FAIL",
      criteria: JSON.stringify([{ n: 2, verdict: "FAIL", evidence: "GET /health gave 500" }]),
    },
    USAGE,
  );
  store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "T",
    description:
      "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\nC2 | kind: post-deploy | actor: verifier | host: local | output: /var/proofs/out.txt | assert: Live.\n",
    saved_at: 1,
  });
  addLiveTl(store, ["p"], clock.now(), runner);
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: config.machines,
    maxEngineers: 2,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ok(undefined),
  };
  const spawned: string[] = [];
  const ctx: TickCtx = {
    config,
    tracker: fakeFactory({ c: fake }).factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async (argv) => {
        spawned.push(String(argv[argv.indexOf("--card") + 1] ?? argv[3]));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
      httpGet: async () => ({ status: 200, body: "no commit here" }),
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const pass = async () => {
    clock.advance(60_000);
    await produceRules("p", ctx);
  };
  return { store, runner, pass, spawned, fake };
}

describe("a send-back that waits for room", () => {
  test("keeps the slot that frees from a new start, then resumes the Engineer", async () => {
    const w = world();
    await w.pass();
    expect(w.runner.resumes).toEqual([]);
    expect(w.spawned).toEqual([]);
    // One slot frees.
    w.store.recordSessionExit(sid(2), null);
    await w.pass();
    expect(w.runner.resumes).toEqual([sid(1)]);
    expect(w.store.cardEventsOfKind("A-1", "verify.sent-back")).toHaveLength(1);
    expect(w.spawned).toEqual([]);
  });

  test("a parked FAIL card keeps no slot: the Todo card starts", async () => {
    const w = world();
    recordPark(w.store, {
      card: "A-1",
      project: "p",
      reason: "hold",
      by: "operator",
      until: null,
      role: "owner",
    });
    await w.pass();
    w.store.recordSessionExit(sid(2), null);
    await w.pass();
    expect(w.runner.resumes).toEqual([]);
    expect(w.spawned).toEqual(["T-1"]);
  });
});
