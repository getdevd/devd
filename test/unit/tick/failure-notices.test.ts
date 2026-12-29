import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type FinishCtx, finishLanded } from "../../../src/tick/done.ts";
import { fillSlots, type SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const COMMIT = "b".repeat(40);
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const ok: CommandResult = { exitCode: 0, stdout: "", stderr: "" };

function world(spawn: (card: string) => CommandResult = () => ok) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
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
    machines: {
      hq: { slots: 4 },
      w1: { slots: 2, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
    },
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  passTodoCards(fake, (f) => f(store));
  const { factory } = fakeFactory({ c: fake });
  const told: string[] = [];
  const toldTo: string[] = [];
  const spawned: string[] = [];
  const tellDown = { on: false };
  const ctx: SlotCtx & FinishCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: factory,
    store,
    life: { clock, runner: addLiveTl(store, ["p"], clock.now()) },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: newTally(),
    seams: {
      spawn: async (argv: readonly string[]) => {
        const card = String(argv[3]);
        spawned.push(card);
        return spawn(card);
      },
    },
    tell: async (argv: readonly string[]) => {
      if (tellDown.on) return { exitCode: 1, stdout: "", stderr: "queue full" };
      told.push(String(argv[2]));
      toldTo.push(String(argv[1]));
      return ok;
    },
  };
  const land = (card: string, verdict: "PASS" | "FAIL") => {
    store.appendEvent("card.landed", { card, connection: "c" });
    store.recordLanding(CardId.parse(card), COMMIT);
    store.recordPmvVerdict(
      {
        card_id: CardId.parse(card),
        commit_sha: COMMIT,
        verdict,
        criteria: JSON.stringify([{ n: 1, verdict, evidence: "it broke" }]),
      },
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
    );
  };
  /** The failures of cards: each is one blocker of its card, and no message. */
  const failures = () => store.listBlockers().map((b) => b.detail);
  return { ctx, tellDown, fake, store, told, toldTo, spawned, land, clock, finish: ctx, failures };
}

const refusal = (card: string, why: string): CommandResult => ({
  exitCode: 1,
  stdout: "",
  stderr: `devd spawn: refused: card ${card} ${why}; nothing was created\n`,
});

describe("fillSlots", () => {
  test("a card with an unmerged base is skipped and the next card is spawned, with no TL message", async () => {
    const w = world((card) =>
      card === "A-1" ? refusal("A-1", "waits for A-9 (In Progress)") : ok,
    );
    w.fake.put("A-1", "Todo", "first");
    w.fake.put("A-2", "Todo", "second");
    await fillSlots(w.ctx, "p");
    expect(w.spawned).toEqual(["A-1", "A-2"]);
    expect(w.told).toEqual(["devd tick: started eng:A-2 on a worker; no reply needed"]);
    expect(
      w.store
        .eventsOfKind("tick.act")
        .filter((e) => e.data.action === "spawn")
        .map((e) => e.data.key),
    ).toEqual(["spawn:A-2"]);
  });

  test("a failed spawn tells the TL once, naming the card and the error, also on a second tick", async () => {
    const w = world(() => ({ exitCode: 1, stdout: "", stderr: "boom: no disk\n" }));
    w.fake.put("A-1", "Todo", "first");
    await fillSlots(w.ctx, "p");
    await fillSlots(w.ctx, "p");
    // The card's failure is one blocker; the second failure stops auto-launch, which is told.
    expect(w.failures()).toHaveLength(1);
    expect(w.failures()[0]).toContain("A-1");
    expect(w.failures()[0]).toContain("boom: no disk");
    expect(w.told).toHaveLength(1);
    expect(w.told[0]).toStartWith("devd tick: auto-launch stopped after two failed launches:");
  });

  test("a tell that is down does not hold the blocker of a refusal: it opens once", async () => {
    const w = world((card) => refusal(card, "has landed"));
    w.fake.put("A-1", "Todo", "first");
    w.tellDown.on = true;
    await fillSlots(w.ctx, "p");
    expect(w.told).toEqual([]);
    expect(w.failures()).toHaveLength(1);
    w.tellDown.on = false;
    await fillSlots(w.ctx, "p");
    expect(w.told).toEqual([]);
    expect(w.failures()).toHaveLength(1);
    expect(w.fake.comments).toHaveLength(1);
  });

  test("a refusal of the card opens one blocker and tells nobody", async () => {
    const w = world((card) => refusal(card, "has landed"));
    w.fake.put("A-1", "Todo", "first");
    await fillSlots(w.ctx, "p");
    await fillSlots(w.ctx, "p");
    expect(w.told).toEqual([]);
    expect(w.failures()).toHaveLength(1);
    expect(w.failures()[0]).toContain("A-1");
    expect(w.failures()[0]).toContain("has landed");
  });
});

describe("finishLanded", () => {
  test("a pass posts the closeout, moves the card and tells the TL once", async () => {
    const w = world();
    w.fake.put("A-1", "In Review", "Add it", "## Goal\n\nDo it.\n");
    w.land("A-1", "PASS");
    await finishLanded(w.finish, w.clock, "p");
    await finishLanded(w.finish, w.clock, "p");
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Done");
    expect(w.fake.comments).toHaveLength(1);
    expect(w.toldTo).toEqual(["tl:p"]);
    expect(w.told).toHaveLength(1);
    expect(w.told[0]).toContain("landed");
    expect(w.told[0]).not.toContain("failed");
  });

  test("a closeout the tracker does not hold keeps the card out of Done and opens one blocker", async () => {
    const w = world();
    w.fake.put("A-1", "In Review", "Add it");
    w.land("A-1", "PASS");
    const comment = w.fake.comment.bind(w.fake);
    w.fake.comment = async (id, body) => comment(id, `${body} (edited)`);
    await finishLanded(w.finish, w.clock, "p");
    await finishLanded(w.finish, w.clock, "p");
    expect(w.fake.cards.get("A-1")?.state.name).toBe("In Review");
    expect(w.failures()).toHaveLength(1);
    expect(w.failures()[0]).toContain("A-1");
  });

  test("a closeout read-back that fails opens one blocker with the tracker error", async () => {
    const w = world();
    w.fake.put("A-1", "In Review", "Add it");
    w.land("A-1", "PASS");
    const card = w.fake.card.bind(w.fake);
    let reads = 0;
    w.fake.card = async (id) =>
      ++reads % 2 === 1 ? card(id) : err({ kind: "request-failed", detail: "tracker down" });
    await finishLanded(w.finish, w.clock, "p");
    await finishLanded(w.finish, w.clock, "p");
    expect(w.fake.cards.get("A-1")?.state.name).toBe("In Review");
    expect(w.failures()).toHaveLength(1);
    expect(w.failures()[0]).toContain("tracker down");
  });

  test("a closeout that differs only in white space is not the posted text", async () => {
    const w = world();
    w.fake.put("A-1", "In Review", "Add it");
    w.land("A-1", "PASS");
    const comment = w.fake.comment.bind(w.fake);
    w.fake.comment = async (id, body) => comment(id, `${body}\n`);
    await finishLanded(w.finish, w.clock, "p");
    expect(w.fake.cards.get("A-1")?.state.name).toBe("In Review");
    expect(w.failures()).toHaveLength(1);
  });

  test("a failed closeout post opens one blocker", async () => {
    const w = world();
    w.fake.put("A-1", "In Review", "Add it");
    w.land("A-1", "PASS");
    w.fake.failOps.add("comment");
    await finishLanded(w.finish, w.clock, "p");
    await finishLanded(w.finish, w.clock, "p");
    expect(w.fake.cards.get("A-1")?.state.name).toBe("In Review");
    expect(w.failures()).toHaveLength(1);
    expect(w.failures()[0]).toContain("A-1");
  });
});
