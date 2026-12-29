/** Fill names the missing spec PASS once for a Ready card it does not start. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { forbidWideTickReads } from "../../helpers/wide-reads.ts";

forbidWideTickReads();

const START = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

const WHY = "not started: no spec PASS; run the spec review on the card body";

function world() {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4 },
    w1: { slots: 1, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
  };
  const config: Config = {
    linear: { key_file: keyFile },
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" } },
    tick: { auto_spawn: true },
    machines,
    maxEngineers: 4,
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const runner = new StubRunner();
  const spawned: string[] = [];
  addLiveTl(store, ["p", "q"], clock.now(), runner);
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines,
    maxEngineers: 4,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const ctx: TickCtx = {
    config,
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async (argv: readonly string[]) => {
        spawned.push(String(argv[3]));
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
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const review = (card: string, round: number, verdict: "PASS" | "FAIL") => {
    store.addSpecReview({
      card_id: card,
      round,
      verdict,
      reply: "",
      draft_sha256: "x",
      draft: null,
    });
    seedSpecState(store, card, verdict);
  };
  const skips = (card: string) =>
    store.eventsOfKind("tick.act").filter((e) => e.data.action === "skip" && e.data.card === card)
      .length;
  const comments = (card: string) =>
    fake.comments
      .filter((c) => c.id === card && c.body.startsWith("not started"))
      .map((c) => c.body);
  return {
    fake,
    review,
    skips,
    comments,
    spawned,
    tick: () => produceRules("p", ctx),
  };
}

describe("fill names the missing spec PASS", () => {
  test("a Ready card with no review is commented once and skipped once", async () => {
    const w = world();
    w.fake.put("B-1", "Todo", "ready");
    await w.tick();
    expect(w.spawned).toEqual([]);
    expect(w.comments("B-1")).toEqual([WHY]);
    expect(w.skips("B-1")).toBe(1);
    await w.tick();
    expect(w.spawned).toEqual([]);
    expect(w.comments("B-1")).toEqual([WHY]);
    expect(w.skips("B-1")).toBe(1);
  });

  test("a Ready card with a latest PASS starts with no comment", async () => {
    const w = world();
    w.fake.put("B-1", "Todo", "ready");
    w.review("B-1", 1, "PASS");
    await w.tick();
    expect(w.spawned).toEqual(["B-1"]);
    expect(w.comments("B-1")).toEqual([]);
    expect(w.skips("B-1")).toBe(0);
  });

  test("PASS then FAIL is skipped", async () => {
    const w = world();
    w.fake.put("B-1", "Todo", "ready");
    w.review("B-1", 1, "PASS");
    w.review("B-1", 2, "FAIL");
    await w.tick();
    expect(w.spawned).toEqual([]);
    expect(w.comments("B-1")).toEqual([WHY]);
  });

  test("FAIL then PASS starts an Engineer with no comment", async () => {
    const w = world();
    w.fake.put("B-1", "Todo", "ready");
    w.review("B-1", 1, "FAIL");
    w.review("B-1", 2, "PASS");
    await w.tick();
    expect(w.spawned).toEqual(["B-1"]);
    expect(w.comments("B-1")).toEqual([]);
  });

  test("a card without PASS first does not take the slot of the passed card second", async () => {
    const w = world();
    w.fake.put("B-1", "Todo", "first");
    w.fake.put("B-2", "Todo", "second");
    w.review("B-2", 1, "PASS");
    await w.tick();
    expect(w.comments("B-1")).toEqual([WHY]);
    expect(w.comments("B-2")).toEqual([]);
    expect(w.spawned).toEqual(["B-2"]);
  });
});
