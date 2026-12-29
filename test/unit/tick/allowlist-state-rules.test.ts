import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import type { FinishCtx } from "../../../src/tick/done.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const COMMIT = "b".repeat(40);
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
/** The card is inside the list, outside it, or the project has no list. */
type Mode = "inside" | "outside" | "none";

function world(mode: Mode, keyFile?: string) {
  const dir = tempDir();
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const project: NonNullable<Config["projects"]>[string] = { repo: "/r", connection: "c" };
  if (mode === "inside") project.issue_allowlist = ["A-1"];
  if (mode === "outside") project.issue_allowlist = ["A-9"];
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
    projects: { p: project },
    ...(keyFile === undefined ? {} : { linear: { key_file: keyFile } }),
  };
  const tracker = fakeFactory({ c: fake }).factory;
  return { dir, clock, store, fake, config, tracker };
}

function tickCtx(w: ReturnType<typeof world>): TickCtx {
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  return {
    config: w.config,
    env: { K: "k" },
    tracker: w.tracker,
    store: w.store,
    unlocked: (body) => body(),
    lockLost: null,
    life: {
      store: w.store,
      clock: w.clock,
      runner: new StubRunner(),
      lockDir: w.dir,
      rolesDir: w.dir,
    },
    version: "0",
    seams: {
      scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }),
      raiseCap: never,
      spawn: never,
      worker: { live: never, stopUnit: never },
    },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
}

/** What the rule did to the card: its state at the tracker and the state-change events. */
const outcome = (w: ReturnType<typeof world>, card = "A-1") => ({
  state: w.fake.cards.get(card)?.state.name,
  moves: w.store.eventsOfKind("card.moved").filter((e) => e.data.card === card).length,
});

describe("landed card with a passed check moves to Done", () => {
  async function run(mode: Mode, finished: boolean) {
    const dir = tempDir();
    const keyFile = join(dir, "linear.key");
    writeFileSync(keyFile, "sentinel-linear-key\n");
    const w = world(mode, keyFile);
    w.fake.put("A-1", "In Review", "card A-1", "", { project: "p" });
    w.store.appendEvent("card.landed", { card: "A-1", connection: "c" });
    w.store.recordLanding(CardId.parse("A-1"), COMMIT);
    w.store.recordPmvVerdict(
      {
        card_id: CardId.parse("A-1"),
        commit_sha: COMMIT,
        verdict: "PASS",
        criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
      },
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
    );
    if (finished) {
      // The closeout is done: only the cached state of the card is left to move.
      w.store.appendEvent("card.finished", { card: "A-1", connection: "c", commit: COMMIT });
      w.store.upsertTrackerCard({
        connection: "c",
        linear_id: LinearId.parse("A-1"),
        title: "t",
        state_id: "s-review",
        state_name: "In Review",
        url: "u",
        refreshed_at: NOW,
      });
    }
    const ctx: FinishCtx = {
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      config: w.config,
      env: { HOME: dir },
      tracker: w.tracker,
      store: w.store,
      failed: false,
      tally: newTally(),
    };
    const mod = await import("../../../src/tick/done.ts");
    expect(mod.finishLanded).toBeDefined();
    await mod.finishLanded(ctx, w.clock, "p");
    return w;
  }

  for (const finished of [false, true]) {
    test(`inside, outside and with no list${finished ? ", closeout done" : ""}`, async () => {
      const got = {
        inside: outcome(await run("inside", finished)),
        outside: outcome(await run("outside", finished)),
        none: outcome(await run("none", finished)),
      };
      expect(got.inside).toEqual({ state: "Done", moves: 1 });
      expect(got.outside).toEqual({ state: "In Review", moves: 0 });
      expect(got.none).toEqual({ state: "Done", moves: 1 });
    });
  }
});

describe("idle-stopped Engineer's card stays In Progress", () => {
  async function run(mode: Mode) {
    const w = world(mode);
    w.fake.put("A-1", "In Progress", "card A-1", "", { project: "p" });
    w.store.insertSession({
      session_id: "s-1",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "s-1",
      cwd: "/w",
      status: "running",
      started_at: NOW,
    });
    w.store.recordSessionExit("s-1", "idle");
    w.store.appendEvent("session.stop-reason", {
      session: "s-1",
      actor: "tick",
      reason: "idle 30 minutes",
    });
    const ctx = tickCtx(w);
    const mod = await import("../../../src/tick/early-stop.ts");
    expect(mod.stopIdleNoWork).toBeDefined();
    await mod.stopIdleNoWork(ctx, "p");
    return w;
  }

  test("inside, outside and with no list", async () => {
    const got = {
      inside: outcome(await run("inside")),
      outside: outcome(await run("outside")),
      none: outcome(await run("none")),
    };
    // The idle stop no longer returns the card, with or without a list.
    expect(got.inside).toEqual({ state: "In Progress", moves: 0 });
    expect(got.outside).toEqual({ state: "In Progress", moves: 0 });
    expect(got.none).toEqual({ state: "In Progress", moves: 0 });
  });
});
