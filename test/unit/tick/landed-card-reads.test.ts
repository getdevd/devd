import { describe, expect, spyOn, test } from "bun:test";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { closeoutHandoff } from "../../../src/tick/finish.ts";
import { type FlagWritten, newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { C1, NOW, world } from "../../helpers/verify-landed-world.ts";

const USAGE = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const TEXT =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\nC2 | kind: post-deploy | actor: verifier | host: local | output: /var/proofs/out.txt | assert: Live.\nC3 | kind: post-merge | assert: Main.\n";
const commitOf = (n: number): string => String(n % 10).repeat(40);

/** The ids that single card reads asked the tracker for. */
const asked = (fake: FakeTracker): string[] =>
  fake.calls.flatMap((c) => (c.op === "card" ? [c.id] : []));

describe("verifyLanded reads the order of the cards that need a verifier only", () => {
  function setup(needing: { id: string; priority: number }[]) {
    const w = world(C1);
    const fake = new FakeTracker(STATES);
    const { factory } = fakeFactory({ c: fake });
    Object.assign(w.ctx, { tracker: factory });
    const settled: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const id = `S-${i}`;
      settled.push(id);
      fake.put(id, "In Review", id, "", { priority: 2 });
      w.store.recordMerge({
        card_id: CardId.parse(id),
        repo: "/r",
        merge_time: NOW - 1,
        card_class: "1-3",
      });
      w.store.appendEvent("card.landed", {
        card: id,
        connection: "c",
        seq: 1,
        commit: commitOf(i),
        repos: [],
      });
      w.store.recordLanding(CardId.parse(id), commitOf(i));
      w.store.saveCardText({
        card_id: LinearId.parse(id),
        connection: "c",
        title: id,
        description: TEXT,
        saved_at: 1,
      });
      w.store.recordPmvVerdict(
        {
          card_id: CardId.parse(id),
          commit_sha: commitOf(i),
          verdict: "PASS",
          criteria: JSON.stringify([
            { n: 2, verdict: "PASS", evidence: "ok" },
            { n: 3, verdict: "PASS", evidence: "ok" },
          ]),
        },
        USAGE,
      );
    }
    for (const { id, priority } of needing) {
      fake.put(id, "In Review", id, "", { priority });
      if (id !== "A-1")
        w.store.saveCardText({
          card_id: LinearId.parse(id),
          connection: "c",
          title: id,
          description: TEXT,
          saved_at: 1,
        });
      w.clock.advance(1000);
      w.store.recordMerge({
        card_id: CardId.parse(id),
        repo: "/r",
        merge_time: NOW - 1,
        card_class: "1-3",
      });
      const seq = 1;
      w.store.appendEvent("card.landed", {
        card: id,
        connection: "c",
        seq,
        commit: C1,
        repos: [],
      });
      w.store.recordLanding(CardId.parse(id), C1);
    }
    return { w, fake, settled };
  }

  test("ten settled cards and one that needs a verifier: no order read", async () => {
    const { w, fake, settled } = setup([{ id: "A-1", priority: 2 }]);
    w.engineer();
    const stepped = spyOn(w.store, "newestLanding");
    await w.run();
    const reads = asked(fake);
    for (const id of settled) expect(reads).not.toContain(id);
    expect(w.spawned).toHaveLength(1);
    expect(w.live()).toContain("verifier");
    // Every landing still went through its own step, which looks up its newest landing.
    const stepIds = new Set(stepped.mock.calls.map((c) => c[0]));
    for (const id of [...settled, "A-1"]) expect(stepIds.has(id)).toBe(true);
    expect(w.errors()).toEqual([]);
  });

  test("two cards that need a verifier are read; the higher priority starts first", async () => {
    const { w, fake, settled } = setup([
      { id: "A-1", priority: 4 },
      { id: "B-2", priority: 1 },
    ]);
    w.engineer();
    for (const card of ["B-2"]) {
      const id = crypto.randomUUID();
      w.store.insertSession({
        session_id: id,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project: "p",
        machine: "hq",
        runtime: "fake",
        handle: id,
        cwd: w.ctx.life.lockDir,
        status: "running",
        started_at: 1_000,
      });
      w.runner.status_.set(id, "running");
    }
    await w.run();
    const reads = new Set(asked(fake));
    for (const id of settled) expect(reads.has(id)).toBe(false);
    expect(reads.has("A-1")).toBe(true);
    expect(reads.has("B-2")).toBe(true);
    // B-2 landed later but ranks higher: it takes the one verifier slot of HQ.
    const first = w.spawned[0] ?? [];
    expect(first[first.indexOf("--card") + 1]).toBe("B-2");
  });
});

describe("closeoutHandoff reads a landed card once", () => {
  const DAY = 24 * 60 * 60 * 1000;

  function setup(cards: string[], cached: string[]) {
    const w = world(C1);
    const fake = new FakeTracker(STATES);
    const { factory } = fakeFactory({ c: fake });
    Object.assign(w.ctx, { tracker: factory });
    for (const id of cards) {
      w.store.appendEvent("card.landed", { card: id, connection: "c", seq: 1, commit: C1 });
      if (cached.includes(id)) {
        fake.put(id, "Done", id);
        w.store.upsertTrackerCard({
          connection: "c",
          linear_id: LinearId.parse(id),
          title: id,
          state_id: "s-done",
          state_name: "Done",
          url: "u",
          refreshed_at: NOW,
        });
      }
    }
    w.clock.advance(DAY);
    const pass = async (): Promise<string[]> => {
      Object.assign(w.ctx, { tally: newTally() });
      const flags: FlagWritten[] = [];
      await closeoutHandoff(w.ctx, "p", flags);
      w.clock.advance(60_000);
      return flags.map((f) => f.card);
    };
    return { fake, store: w.store, pass, clock: w.clock };
  }

  test("a cached row answers with no tracker read and the card gets its flag", async () => {
    const w = setup(["A-1"], ["A-1"]);
    expect(await w.pass()).toEqual(["A-1"]);
    expect(asked(w.fake)).toEqual([]);
  });

  test("a not-found card is read once over five passes and again after a new landing", async () => {
    const w = setup(["A-9"], []);
    for (let i = 0; i < 5; i++) expect(await w.pass()).toEqual([]);
    expect(asked(w.fake)).toEqual(["A-9"]);
    expect(w.store.eventsOfKind("tick.card-missing")).toHaveLength(1);
    w.store.appendEvent("card.landed", { card: "A-9", connection: "c", seq: 2, commit: C1 });
    w.clock.advance(DAY);
    for (let i = 0; i < 3; i++) await w.pass();
    expect(asked(w.fake)).toEqual(["A-9", "A-9"]);
  });

  test("a read that fails on the network is not stored", async () => {
    const w = setup(["A-9"], []);
    w.fake.failWith = { kind: "request-failed", detail: "down" };
    await w.pass();
    await w.pass();
    expect(asked(w.fake)).toEqual(["A-9", "A-9"]);
    expect(w.store.eventsOfKind("tick.card-missing")).toHaveLength(0);
  });
});
