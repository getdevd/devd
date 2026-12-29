import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { cardIsDone } from "../../../src/tick/finish.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const WORKING = [
  { id: "s-ready", name: "Queued" },
  { id: "s-doing", name: "Doing" },
  { id: "s-check", name: "Checking" },
  { id: "s-done", name: "Done", type: "completed" },
];
const baseStates = { ready: "Queued", in_progress: "Doing", in_review: "Checking", done: "Done" };
const AC = "text\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.";

/** The two setups: no `canceled` key (state Canceled), and `canceled: "Dropped"`. */
type Setup = { label: string; key: string | undefined; name: string; id: string };
const SETUPS: readonly [Setup, Setup] = [
  { label: "the default Canceled", key: undefined, name: "Canceled", id: "s-canceled" },
  { label: "canceled: Dropped", key: "Dropped", name: "Dropped", id: "s-dropped" },
];

const stateOf = (s: Setup) => ({ id: s.id, name: s.name, type: "canceled" });
const statesOf = (s: Setup) => ({
  ...baseStates,
  ...(s.key === undefined ? {} : { canceled: s.key }),
});

function world(s: Setup, extraStates: readonly { id: string; name: string; type?: string }[]) {
  const fake = new FakeTracker([...WORKING, ...extraStates]);
  const config = {
    claude_model: "claude-opus-5-5",
    connections: {
      one: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "DEVD_TEST_KEY",
        states: statesOf(s),
      },
    },
    projects: { p1: { repo: "/r/o/one", connection: "one" } },
  };
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const body = join(home, "body.md");
  writeFileSync(body, "new text\n");
  const dbPath = join(home, ".devd", "devd.db");
  const { factory } = fakeFactory({ one: fake });
  async function cli(argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
      env: { HOME: home, DEVD_TEST_KEY: "sekret" },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never");
      },
      git: () => {
        throw new Error("never");
      },
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  function db<T>(f: (st: Store) => T): T {
    const st = Store.open(dbPath, new FakeClock(5_000));
    if (!st.ok) throw new Error(st.error.kind);
    try {
      return f(st.value);
    } finally {
      st.value.close();
    }
  }
  const loaded = loadConfig(join(home, ".devd", "config.json"));
  expect(loaded.ok).toBe(true);
  if (!loaded.ok) throw new Error("config");
  const clock = new FakeClock(5_000);
  const store = Store.open(join(home, ".devd", "tick.db"), clock);
  if (!store.ok) throw new Error("store");
  const never = async (): Promise<never> => {
    throw new Error("not used");
  };
  class NoRunner implements SessionRunner {
    start = never;
    stop = never;
    status = never;
    usage = never;
    buckets = never;
    idle = never;
    machineSessions = never;
    outsideWork = never;
    detach = never;
    once = never;
    sendKeys = never;
    pane = never;
    activity = never;
    resume = never;
  }
  const runner = new NoRunner();
  const ctx: TickCtx = {
    config: loaded.value,
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store: store.value,
    life: {
      store: store.value,
      runner,
      runnerFor: () => runner,
      machines: { hq: { slots: 4 } },
      clock,
      lockDir: join(home, "locks"),
      rolesDir: join(home, "roles"),
      ensure: async () => ok(undefined),
    },
    version: "0.0.0",
    env: { HOME: home, DEVD_TEST_KEY: "sekret" },
    seams: { scan: never, raiseCap: never, spawn: never, worker: { live: never, stopUnit: never } },
    escalation: { to: [], afterTicks: 1 },
    tell: never,
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  return { fake, cli, db, body, ctx };
}

async function doneDependency(ctx: TickCtx, project: string, own: string, reason: string | null) {
  const mod = await import("../../../src/tick/rules.ts");
  expect(mod.doneDependency).toBeDefined();
  return mod.doneDependency(ctx, project, own, reason);
}

describe("devd card move <id> canceled", () => {
  test("moves the card and records nothing as done or landed", async () => {
    const w = world(SETUPS[0], [stateOf(SETUPS[0])]);
    w.fake.put("A-1", "Doing", "t", AC);
    w.db((s) =>
      s.upsertCard({
        card_id: CardId.parse("A-1"),
        repo: "/r/r",
        card_class: null,
        spawn_time: null,
        merge_time: null,
        wall_time_ms: null,
        input_tokens: null,
        cache_read_tokens: null,
        cache_creation_tokens: null,
        output_tokens: null,
      }),
    );
    // A landed card as a control: the landed-only filter below must keep it.
    w.db((s) =>
      s.upsertCard({
        card_id: CardId.parse("A-2"),
        repo: "/r/r",
        card_class: null,
        spawn_time: null,
        merge_time: 5_000,
        wall_time_ms: null,
        input_tokens: null,
        cache_read_tokens: null,
        cache_creation_tokens: null,
        output_tokens: null,
      }),
    );
    const res = await w.cli(["card", "move", "A-1", "canceled", "--project", "p1"]);
    expect(res.code).toBe(0);
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Canceled");
    w.db((s) => {
      expect(s.getCard(CardId.parse("A-1"))?.merge_time).toBeNull();
      const kinds = s.listEvents().map((e) => e.kind);
      expect(kinds).not.toContain("card.done");
      expect(kinds).not.toContain("card.landed");
    });
    const report = await w.cli(["metrics", "--json"]);
    expect(report.code).toBe(0);
    const cards: { card_id: string; merge_time: unknown }[] = JSON.parse(report.out).cards;
    expect(cards.map((c) => c.card_id).sort()).toEqual(["A-1", "A-2"]);
    expect(cards.find((c) => c.card_id === "A-1")?.merge_time).toBe("no data");
    // `--since` keeps only cards with a merge time, so a canceled card is not among them.
    const landed = await w.cli(["metrics", "--json", "--since", "1970-01-01"]);
    expect(landed.code).toBe(0);
    const kept: { card_id: string }[] = JSON.parse(landed.out).cards;
    expect(kept.map((c) => c.card_id)).toEqual(["A-2"]);
  });

  test("with states.canceled the card goes to that state; with none on the team it fails", async () => {
    const w = world(SETUPS[1], [stateOf(SETUPS[1])]);
    w.fake.put("A-1", "Doing", "t", AC);
    expect((await w.cli(["card", "move", "A-1", "canceled", "--project", "p1"])).code).toBe(0);
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Dropped");

    const bare = world(SETUPS[1], []);
    bare.fake.put("A-1", "Doing", "t", AC);
    const res = await bare.cli(["card", "move", "A-1", "canceled", "--project", "p1"]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain('the team has no state named "Dropped"');
  });

  test("a plain list works on a team with no canceled state and omits a canceled card", async () => {
    const w = world(SETUPS[0], []);
    w.fake.put("A-1", "Doing", "t", AC);
    const res = await w.cli(["card", "list", "--project", "p1"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("A-1");
    const withState = world(SETUPS[0], [stateOf(SETUPS[0])]);
    withState.fake.put("A-1", "Doing", "t", AC);
    withState.fake.put("A-2", "Canceled", "gone", AC);
    const listed = await withState.cli(["card", "list", "--project", "p1"]);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain("A-1");
    expect(listed.out).not.toContain("A-2");
  });
});

describe.each(SETUPS)("a canceled card, with $label", (s) => {
  test("its text is not edited", async () => {
    const w = world(s, [stateOf(s)]);
    w.fake.put("A-1", s.name, "t", "old");
    const res = await w.cli(["card", "edit", "A-1", "--body-file", w.body, "--project", "p1"]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("A-1 is canceled; its text is not edited");
    expect(w.fake.calls.some((c) => c.op === "updateCard")).toBe(false);
  });

  test("a block that waits on it is treated as for a Done card", async () => {
    const w = world(s, [stateOf(s)]);
    w.fake.put("A-9", s.name, "t", "x");
    expect(await doneDependency(w.ctx, "p1", "A-1", "waiting for A-9")).toBe("A-9");
    expect(await cardIsDone(w.ctx, "p1", "A-9")).toBe(true);
    w.fake.put("A-8", "Doing", "t", "x");
    expect(await doneDependency(w.ctx, "p1", "A-1", "waiting for A-8")).toBeNull();
  });
});

test("with Dropped configured, a team state named Canceled is not closed when it has no type", async () => {
  const s = SETUPS[1];
  const w = world(s, [stateOf(s), { id: "s-old", name: "Canceled" }]);
  w.fake.put("A-9", "Canceled", "t", "x");
  expect(await doneDependency(w.ctx, "p1", "A-1", "waiting for A-9")).toBeNull();
  expect(await cardIsDone(w.ctx, "p1", "A-9")).toBe(false);
  w.fake.put("A-2", "Canceled", "t", "old");
  const res = await w.cli(["card", "edit", "A-2", "--body-file", w.body, "--project", "p1"]);
  expect(res.code).toBe(0);
});

describe("a card in Duplicate, a state the tracker types canceled", () => {
  const DUPLICATE = { id: "s-duplicate", name: "Duplicate", type: "canceled" };

  test("its text is not edited", async () => {
    const w = world(SETUPS[0], [stateOf(SETUPS[0]), DUPLICATE]);
    w.fake.put("A-1", "Duplicate", "t", "old");
    const res = await w.cli(["card", "edit", "A-1", "--body-file", w.body, "--project", "p1"]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("A-1 is canceled; its text is not edited");
    expect(w.fake.calls.some((c) => c.op === "updateCard")).toBe(false);
  });

  test("a read of it drops its pin; a read of an open card keeps that pin", async () => {
    const w = world(SETUPS[0], [stateOf(SETUPS[0]), DUPLICATE]);
    w.fake.put("A-1", "Duplicate", "t", AC);
    w.fake.put("A-2", "Doing", "t", AC);
    w.db((st) => st.replacePins("p1", ["A-1", "A-2"]));
    expect((await w.cli(["card", "show", "A-1", "--project", "p1"])).code).toBe(0);
    expect((await w.cli(["card", "show", "A-2", "--project", "p1"])).code).toBe(0);
    expect(w.db((st) => st.pinnedCards("p1"))).toEqual(["A-2"]);
  });
});
