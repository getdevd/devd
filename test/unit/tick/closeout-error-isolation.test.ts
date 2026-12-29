/** A closeout that throws for one card does not stop the other cards or the fill step. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const COMMIT = "a".repeat(40);
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** One worker slot, one ready card `R-1`, and the landed cards `A-1` and `B-1` with a PASS check. */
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
  passTodoCards(fake, (f) => f(store));
  const { factory } = fakeFactory({ c: fake });
  const runner = new StubRunner();
  for (const card of ["A-1", "B-1"]) {
    fake.put(card, "In Review", `landed ${card}`);
    store.appendEvent("card.landed", { card, connection: "c" });
    store.recordLanding(CardId.parse(card), COMMIT);
    store.recordPmvVerdict(
      {
        card_id: CardId.parse(card),
        commit_sha: COMMIT,
        verdict: "PASS",
        criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
      },
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
    );
  }
  fake.put("R-1", "Todo", "ready");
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
  const tick = () => produceRules("p", ctx);
  return { tick, store, fake, spawned };
}

type World = ReturnType<typeof world>;

/** The comment call of `card` throws, inside its closeout. */
function breakComment(w: World, card: string) {
  const real = w.fake.comment.bind(w.fake);
  w.fake.comment = async (id, body) => {
    if (id === card) throw new Error(`comment of ${card} broke`);
    return real(id, body);
  };
}

describe("closeout error isolation", () => {
  const breaks: [string, (w: World, card: string) => void][] = [
    ["while the closeout is posted", breakComment],
  ];
  for (const [when, brk] of breaks) {
    test(`a closeout that throws ${when} writes one tick.error and the fill step still runs`, async () => {
      const w = world();
      brk(w, "A-1");
      await w.tick();
      const errors = w.store.eventsOfKind("tick.error");
      expect(errors).toHaveLength(1);
      expect(String(errors[0]?.data.error)).toContain("A-1 broke");
      expect(w.spawned).toHaveLength(1);
    });

    test(`a closeout that throws ${when} for card A does not stop the closeout of card B`, async () => {
      const w = world();
      brk(w, "A-1");
      await w.tick();
      expect(w.fake.cards.get("B-1")?.state.name).toBe("Done");
    });
  }
});
