import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { requestEmDigest } from "../../../src/tick/em-digest.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { MIN, SPEND_NOW, spendRig } from "../../helpers/spend-rig.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { forbidWideTickReads } from "../../helpers/wide-reads.ts";

/** The spend rules, loaded inside the tests: a base without them fails by assertion, not by a load error. */
async function load() {
  const mod = await import("../../../src/tick/spend.ts").catch(() => null);
  expect(mod?.cardSpendCap).toBeDefined();
  if (mod === null) throw new Error("src/tick/spend.ts is missing");
  return mod;
}

/** A card at 10 USD (m-hi) and another at 2 USD (m-lo). */
function twoCards(config: Config) {
  const r = spendRig(config);
  const big = r.session("eng:C-1", "engineer", "C-1");
  const small = r.session("eng:C-2", "engineer", "C-2");
  r.turnOf(big, "m-hi", 1);
  r.turnOf(small, "m-lo", 1);
  return { ...r, big, small };
}

describe("card cap", () => {
  test("a card over its cap is stopped once, with one TL message and one owner request, over 3 passes", async () => {
    const { cardSpendCap } = await load();
    const r = twoCards({ spend: { card_usd: 5 } });
    for (let i = 0; i < 3; i++) await cardSpendCap(r.ctx(), "p");
    expect(r.runner.stops).toEqual([r.big]);
    expect(r.store.getSession(r.big)).toMatchObject({
      status: "gone",
      exit_reason: "stop",
      stop_actor: "tick",
    });
    expect(r.store.getSession(r.small)?.status).toBe("running");
    const tl = r.store.messagesOf(["tl:p"]).filter((m) => m.text.includes("card spend cap"));
    expect(tl).toHaveLength(1);
    expect(tl[0]?.text).toContain("card spend cap");
    expect(tl[0]?.text).toContain("$10.00");
    const owner = r.store.openOwnerMessages();
    expect(owner).toHaveLength(1);
    expect(owner[0]).toMatchObject({ card_id: "C-1" });
    expect(owner[0]?.text).toStartWith("ACTION:");
    expect(r.store.eventsOfKind("session.stop-reason").map((e) => e.data.reason)).toEqual([
      "card spend cap",
    ]);
  });

  test("an owner resume after the stop is not stopped again", async () => {
    const { cardSpendCap } = await load();
    const r = twoCards({ spend: { card_usd: 5 } });
    await cardSpendCap(r.ctx(), "p");
    r.store.insertSession(
      {
        session_id: "00000000-0000-4000-8000-0000000000ff",
        name: "eng:C-1",
        role: "engineer",
        card_id: "C-1",
        project: "p",
        machine: "hq",
        runtime: "fake",
        handle: "x",
        cwd: r.home,
        status: "running",
        started_at: SPEND_NOW,
      },
      { at: SPEND_NOW },
    );
    await cardSpendCap(r.ctx(), "p");
    expect(r.runner.stops).toEqual([r.big]);
    expect(r.store.openOwnerMessages()).toHaveLength(1);
  });

  test("a session that had already ended is held down by the cap until a resume", async () => {
    const { cardSpendCap, stoppedByCardCap } = await load();
    const r = twoCards({ spend: { card_usd: 5 } });
    r.runner.status_.set(r.big, "stopped");
    await cardSpendCap(r.ctx(), "p");
    const row = r.store.getSession(r.big);
    // The runner found the session ended, so devd records no exit reason: the crash rule would resume it.
    expect(row).toMatchObject({ status: "gone", exit_reason: null });
    if (row === null) throw new Error("no row");
    expect(stoppedByCardCap(r.store, row)).toBe(true);
    r.store.appendEvent("session.resume", { session: r.big });
    expect(stoppedByCardCap(r.store, row)).toBe(false);
  });

  test("with no cap set nothing stops, at any cost", async () => {
    const { cardSpendCap, dayCapHeld } = await load();
    const r = spendRig({});
    const id = r.session("eng:C-1", "engineer", "C-1");
    r.turnOf(id, "m-hi", 100_000); // 1 billion USD
    await cardSpendCap(r.ctx(), "p");
    expect(dayCapHeld(r.ctx(), "p")).toBe(false);
    expect(r.runner.stops).toEqual([]);
    expect(r.store.getSession(id)?.status).toBe("running");
    expect(r.store.messagesOf(["tl:p"]).filter((m) => m.text.includes("spend cap"))).toEqual([]);
    expect(r.store.openOwnerMessages()).toEqual([]);
  });
});

describe("day cap", () => {
  test("at or under the day cap it holds nothing", async () => {
    const { dayCapHeld } = await load();
    const r = twoCards({ spend: { day_usd: 12 } });
    expect(dayCapHeld(r.ctx(), "p")).toBe(false);
    expect(r.store.messagesOf(["em"])).toEqual([]);
  });
});

describe("digest spend line", () => {
  test("holds the day total of the UTC day only", async () => {
    const r = spendRig({});
    r.session("em", "em", null);
    const c59 = r.session("eng:C-59", "engineer", "C-59");
    const c61 = r.session("eng:C-61", "engineer", "C-61");
    const done = r.session("eng:C-0", "engineer", "C-0");
    r.turnOf(c59, "m-hi", 0.3); // 3 USD
    r.turnOf(c61, "m-hi", 0.5); // 5 USD
    r.turnOf(done, "m-lo", 1); // 2 USD, but the card landed: it is finished, not stalled
    r.store.recordSessionExit(done, "done");
    r.store.appendEvent("card.landed", { card: "C-0" });
    // A card that landed and was then resumed counts again, also when a cap has stopped it since.
    const resumed = r.session("eng:C-R", "engineer", "C-R");
    r.turnOf(resumed, "m-lo", 0.5); // 1 USD
    r.clock.advance(-120 * MIN);
    r.store.appendEvent("card.landed", { card: "C-R" });
    r.clock.advance(30 * MIN);
    r.store.appendEvent("session.resume", { session: resumed });
    r.clock.advance(90 * MIN);
    r.store.recordSessionExit(resumed, "stop"); // a cap stopped it since
    const capped = r.session("eng:C-S", "engineer", "C-S");
    r.turnOf(capped, "m-lo", 2); // 4 USD on a card a cap stopped: stalled, though no session runs
    r.store.recordSessionExit(capped, "stop");
    // A turn before the UTC day started is not spent today.
    r.turnOf(c61, "m-hi", 7, 13 * 60);
    // Progress events are stored at the clock's time: move it back, write them, move it forward.
    r.clock.advance(-59 * MIN);
    r.store.appendEvent("verify.attempt", { card: "C-59" });
    r.clock.advance(-2 * MIN);
    r.store.appendEvent("verify.attempt", { card: "C-61" });
    r.clock.advance(61 * MIN);
    const id = requestEmDigest(r.store, {}, SPEND_NOW + 0, { HOME: r.home });
    expect(id).not.toBeNull();
    const text = r.store.getMessage(id ?? 0)?.text ?? "";
    expect(text).toContain("\nSpend today: 15.00 USD");
  });

  test("holds the turns of a card whose session logs a turn after the landing", () => {
    const r = spendRig({});
    r.session("em", "em", null);
    r.clock.advance(-95 * MIN);
    const same = r.session("eng:C-T", "engineer", "C-T");
    r.turnOf(same, "m-lo", 0.5); // 1 USD, before the landing
    r.store.appendEvent("card.landed", { card: "C-T" });
    r.clock.advance(5 * MIN);
    r.turnOf(same, "m-lo", 0.5); // 1 USD, after the landing, in the same session
    r.store.recordSessionExit(same, "stop");
    r.clock.advance(90 * MIN);
    const id = requestEmDigest(r.store, {}, SPEND_NOW + 0, { HOME: r.home });
    const text = r.store.getMessage(id ?? 0)?.text ?? "";
    expect(text).toContain("\nSpend today: 2.00 USD");
  });
});

forbidWideTickReads();

const START = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

function tickWorld(dayUsd: number) {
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
    spend: { day_usd: dayUsd },
    // This world measures the day cap: its 9 USD of turns are 0.9 million tokens in one turn.
    engineer: { max_context_tokens: 0 },
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const runner = new StubRunner();
  const spawned: string[] = [];
  // One running Engineer that spent 10 USD today (1 M input tokens at 10 USD per M).
  mkdirSync(join(dir, ".devd"), { recursive: true });
  writeFileSync(
    join(dir, ".devd", "prices.json"),
    `{"rows":[\n${JSON.stringify({ provider: "anthropic", model: "m-hi", effective_from: "2026-01-01", input: 10, cache_write: 0, cache_read: 0, output: 0, source: "test" })}\n]}\n`,
  );
  store.insertSession(
    {
      session_id: "00000000-0000-4000-8000-0000000000aa",
      name: "eng:X-1",
      role: "engineer",
      card_id: "X-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "x",
      cwd: dir,
      status: "running",
      started_at: START - 60_000,
    },
    { at: START - 60_000 },
  );
  store.recordSegmentMessages("00000000-0000-4000-8000-0000000000aa", [
    {
      id: "t1",
      model: "m-hi",
      tool: "claude",
      cli_version: "1",
      at: START - 60_000,
      usage: {
        input_tokens: 1_000_000,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        output_tokens: 0,
      },
    },
  ]);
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
  return {
    fake,
    store,
    runner,
    spawned,
    tick: () => produceRules("p", ctx),
  };
}

describe("the day cap in the tick pass (produceRules)", () => {
  test("over the cap a Ready card with a spec PASS is not started and the running Engineer stays", async () => {
    const w = tickWorld(9);
    w.fake.put("B-1", "Todo", "ready");
    w.store.addSpecReview({
      card_id: "B-1",
      round: 1,
      verdict: "PASS",
      reply: "",
      draft_sha256: "x",
      draft: null,
    });
    seedSpecState(w.store, "B-1", "PASS");
    for (let i = 0; i < 3; i++) await w.tick();
    expect(w.spawned).toEqual([]);
    expect(w.runner.stops).toEqual([]);
    expect(w.store.getSession("00000000-0000-4000-8000-0000000000aa")?.status).toBe("running");
    expect(w.store.messagesOf(["em"]).filter((m) => m.text.includes("day cap"))).toHaveLength(1);
  });

  test("at the cap the same card starts", async () => {
    const w = tickWorld(10);
    w.fake.put("B-1", "Todo", "ready");
    w.store.addSpecReview({
      card_id: "B-1",
      round: 1,
      verdict: "PASS",
      reply: "",
      draft_sha256: "x",
      draft: null,
    });
    seedSpecState(w.store, "B-1", "PASS");
    await w.tick();
    expect(w.spawned).toEqual(["B-1"]);
  });
});
