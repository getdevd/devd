/** One blocker record: its openers, its one delivery, its three ends, the EM's answer and the bound. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { type BlockerRow, Store } from "../../../src/core/store.ts";
import {
  answerBlocker,
  type BlockerCheck,
  escalateBlocker,
  FAILURE_PASSES,
  markerOf,
  observeFailure,
  observeIdleCards,
  openBlocker,
} from "../../../src/tick/blocker.ts";
import { blockerPass } from "../../../src/tick/blocker-pass.ts";
import { emBlockerLines } from "../../../src/tick/em-digest.ts";
import { recordError, type TickCtx } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { loose } from "../../helpers/loose.parser.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const config: Config = loose<Config>({
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
    },
  },
  projects: { p: { repo: "/r/p", connection: "c" } },
  // An install with a tech lead: the blocker routes below name `tl:p`.
  machines: { hq: { slots: 2 } },
});

function world() {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker([
    { id: "todo", name: "Todo" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
  ]);
  fake.put("A-1", "Doing", "one", "text");
  fake.put("A-2", "Doing", "two", "text");
  const { factory } = fakeFactory({ c: fake });
  const spawned: string[][] = [];
  let origin: string | null = "the card does not match origin";
  const ctx = loose<TickCtx>({
    config,
    env: { K: "key" },
    tracker: factory,
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: { errors: 0, errorEvents: 0 },
    seams: {
      originCheck: async () => origin,
      spawn: async (argv: readonly string[]) => {
        spawned.push([...argv]);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
  });
  const open = (
    card = "A-1",
    cause = "spec-review.origin",
    check: BlockerCheck = { kind: "origin" },
  ) =>
    openBlocker(store, {
      card,
      project: "p",
      cause,
      detail: "detail",
      remedy: { kind: "card-edit", text: "remove x" },
      check,
    }).blocker;
  const get = (id: number): BlockerRow => {
    const b = store.getBlocker(id);
    if (b === null) throw new Error("no blocker");
    return b;
  };
  const pass = async (minutes = 1) => {
    clock.advance(minutes * MIN);
    await blockerPass(ctx);
  };
  const tl = () => store.messagesOf(["tl:p"]).filter((m) => m.message_kind === "blocker-tl");
  const em = () => store.messagesOf(["em"]).filter((m) => m.message_kind === "blocker-em");
  return {
    clock,
    store,
    fake,
    ctx,
    open,
    get,
    pass,
    tl,
    em,
    spawned,
    setOrigin: (v: string | null) => (origin = v),
  };
}

describe("one blocker for a card and cause", () => {
  test("opens once with the TL as owner and a deadline 30 minutes on; a repeat opens none", () => {
    const w = world();
    const first = w.open();
    expect(first).toMatchObject({
      owner: "tl:p",
      state: "open",
      remedy_kind: "card-edit",
      deadline_at: START + 30 * MIN,
      tl_deliveries: 0,
    });
    expect(w.open().id).toBe(first.id);
    expect(w.store.listBlockers()).toHaveLength(1);
  });

  test("two causes of one card hold two ids; escalating one leaves the other with the TL", async () => {
    const w = world();
    const a = w.open("A-1", "spec-review.origin");
    const b = w.open("A-1", "resume.worktree-missing", { kind: "holder-answer" });
    expect(a.id).not.toBe(b.id);
    const done = await escalateBlocker(w.store, w.fake, a.id, "no fix known", { by: "tl:p" });
    expect(done.ok).toBe(true);
    expect(w.get(a.id)).toMatchObject({ state: "open", owner: "em" });
    expect(w.get(b.id)).toMatchObject({ state: "open", owner: "tl:p" });
  });
});

describe("failure counts", () => {
  test("a card error on 3 passes in a row opens a blocker at the third, not before", () => {
    const w = world();
    const seen: (number | null)[] = [];
    for (let i = 1; i <= FAILURE_PASSES; i++) {
      w.store.beginPass("p");
      const b = observeFailure(w.store, "p", "A-1", "resume", "boom");
      seen.push(b?.id ?? null);
      w.store.endPass("p");
    }
    expect(seen.slice(0, 2)).toEqual([null, null]);
    expect(seen[2]).not.toBeNull();
  });

  test("a pass that meets the card with no failure starts the count again", () => {
    const w = world();
    for (const fails of [true, true, false, true]) {
      w.store.beginPass("p");
      if (fails) observeFailure(w.store, "p", "A-1", "resume", "boom");
      w.store.endPass("p");
    }
    expect(w.store.listBlockers()).toEqual([]);
  });

  test("recordError counts a stage error of a card; an ordinary wait counts none", () => {
    const w = world();
    const { ctx } = w;
    for (let i = 0; i < 3; i++) {
      w.store.beginPass("p");
      recordError(ctx, "p", "A-1", "row", "the stage failed");
      w.store.endPass("p");
    }
    expect(w.store.listBlockers().map((b) => b.cause)).toEqual(["card-error.row"]);
    const w2 = world();
    for (let i = 0; i < 3; i++) {
      w2.store.beginPass("p");
      w2.store.appendEvent("tick.deferral", {
        project: "p",
        card: "A-1",
        stage: "resume",
        error: "x",
      });
      w2.store.endPass("p");
    }
    expect(w2.store.listBlockers()).toEqual([]);
  });
});

describe("idle cards with no Engineer", () => {
  test("a free card with no session opens a blocker after 60 minutes; a held card opens none", () => {
    const w = world();
    for (let i = 0; i < 61; i++) {
      w.clock.advance(MIN);
      w.store.beginPass("p");
      observeIdleCards({ store: w.store }, "p", ["A-1", "A-2"], new Set(["A-2"]));
      w.store.endPass("p");
    }
    expect(w.store.listBlockers().map((b) => b.card)).toEqual(["A-1"]);
  });
});

describe("a verifier blocker ends on the verifier moving", () => {
  test("the verifier check passes only when a verifier ran, a verdict came or it was reopened", async () => {
    const w = world();
    const b = w.open("A-1", "verifier-config-gap", { kind: "verifier-moved" });
    await w.pass(0);
    await w.pass(1);
    expect(w.get(b.id).state).toBe("open");
    w.store.appendEvent("verify.reopened", { card: "A-1", by: "tl:p" });
    await w.pass(1);
    expect(w.get(b.id)).toMatchObject({ state: "closed", closing_fact: "check passes" });
  });
});

describe("delivery and the three ends", () => {
  test("delivered once at the first pass and on none of the next 20 before the deadline", async () => {
    const w = world();
    const b = w.open();
    await w.pass(0);
    expect(w.tl()).toHaveLength(1);
    expect(w.get(b.id).tl_deliveries).toBe(1);
    for (let i = 0; i < 20; i++) await w.pass(1);
    expect(w.tl()).toHaveLength(1);
    expect(w.get(b.id)).toMatchObject({ tl_deliveries: 1 });
    expect(w.tl()[0]?.text).toContain(`blocker ${b.id} on A-1`);
    expect(w.tl()[0]?.text).toContain("devd blocker escalate");
  });

  test("a message to someone else does not end it; the check passing on the stored text does", async () => {
    const w = world();
    const b = w.open();
    await w.pass(0);
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "eng:A-1",
      text: "hello",
    });
    await w.pass(1);
    expect(w.get(b.id).state).toBe("open");
    // Nothing stored for the card yet: the check cannot run, so it does not pass.
    w.setOrigin(null);
    await w.pass(1);
    expect(w.get(b.id).state).toBe("open");
    w.store.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "c",
      title: "one",
      description: "text",
      saved_at: START,
    });
    await w.pass(1);
    expect(w.get(b.id)).toMatchObject({ state: "closed", closing_fact: "check passes" });
    expect(w.get(b.id).closed_at).not.toBeNull();
  });

  test("a changed stage closes nothing", async () => {
    const w = world();
    const row = (state: string) => ({
      linear_id: LinearId.parse("A-1"),
      connection: "c",
      title: "one",
      state_id: state,
      state_name: state,
      url: "u",
      refreshed_at: 1,
    });
    w.store.upsertTrackerCard(row("In Progress"));
    const b = w.open("A-1", "x", { kind: "holder-answer" });
    await w.pass(1);
    w.store.upsertTrackerCard(row("In Review"));
    await w.pass(1);
    expect(w.get(b.id).state).toBe("open");
  });

  test("escalated: one comment, holder em, open, one EM message, same stage", async () => {
    const w = world();
    const b = w.open();
    const done = await escalateBlocker(w.store, w.fake, b.id, "I cannot fix this", { by: "tl:p" });
    expect(done.ok).toBe(true);
    const comments = w.fake.comments.filter((c) => c.id === "A-1");
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body.startsWith("blocked on EM:")).toBe(true);
    expect(comments[0]?.body).toContain(markerOf(b.id));
    expect(w.get(b.id)).toMatchObject({
      owner: "em",
      state: "open",
      em_deliveries: 1,
    });
    expect(w.get(b.id).comment_id).not.toBeNull();
    expect(w.em()).toHaveLength(1);
    // A second escalation is refused.
    const again = await escalateBlocker(w.store, w.fake, b.id, "again", { by: "tl:p" });
    expect(again.ok).toBe(false);
    expect(w.fake.comments).toHaveLength(1);
  });

  test("a comment that fails leaves the blocker with the TL and stores nothing", async () => {
    const w = world();
    const b = w.open();
    const done = await escalateBlocker(
      w.store,
      {
        card: w.fake.card.bind(w.fake),
        comment: async () => ({ ok: false, error: { kind: "request-failed", detail: "x" } }),
      },
      b.id,
      "r",
      { by: "tl:p" },
    );
    expect(done.ok).toBe(false);
    expect(w.get(b.id)).toMatchObject({
      owner: "tl:p",
      state: "open",
      comment_id: null,
      em_deliveries: 0,
    });
    expect(w.em()).toHaveLength(0);
  });

  test("a run stopped after the comment, run again, ends with one comment and the EM as holder", async () => {
    const w = world();
    const b = w.open();
    // The first run posted the comment and stopped before the store write.
    await w.fake.comment(LinearId.parse("A-1"), `blocked on EM: r ${markerOf(b.id)}`);
    const done = await escalateBlocker(w.store, w.fake, b.id, "r", { by: "tl:p" });
    expect(done.ok).toBe(true);
    expect(w.fake.comments.filter((c) => c.id === "A-1")).toHaveLength(1);
    expect(w.get(b.id)).toMatchObject({ state: "open", owner: "em" });
    expect(w.get(b.id).comment_id).toMatch(/A-1#/);
  });

  test("missing capability stores one capability-gap record with the cause", async () => {
    const w = world();
    const b = w.open();
    const done = await escalateBlocker(w.store, w.fake, b.id, "no tool", {
      by: "tl:p",
      capability: "staging log reader",
    });
    expect(done.ok).toBe(true);
    const gaps = w.store.listGaps().filter((g) => g.cause_kind === "missing-capability");
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ project: "p", resource: "staging log reader", cards: ["A-1"] });
    expect(w.get(b.id)).toMatchObject({ state: "open", owner: "em" });
  });
});

describe("after an escalation", () => {
  const escalated = async (tlDeliveries: 0 | 1) => {
    const w = world();
    const b = w.open();
    if (tlDeliveries === 1) await w.pass(0);
    await escalateBlocker(w.store, w.fake, b.id, "r", { by: "tl:p" });
    return { w, id: b.id };
  };

  test("20 passes and a virtual day send nothing and miss nothing", async () => {
    const { w, id } = await escalated(1);
    const before = [w.tl().length, w.em().length];
    for (let i = 0; i < 20; i++) await w.pass(1);
    await w.pass(24 * 60);
    expect([w.tl().length, w.em().length]).toEqual(before);
    expect(w.get(id)).toMatchObject({ state: "open", owner: "em" });
    expect(w.spawned).toEqual([]);
  });

  test("an answer with the check still failing and one TL delivery goes back to the TL once", async () => {
    const { w, id } = await escalated(1);
    expect(answerBlocker(w.store, id, "try X")).toBeNull();
    await w.pass(1);
    expect(w.get(id)).toMatchObject({ owner: "tl:p", state: "open", tl_deliveries: 2 });
    expect(w.tl()).toHaveLength(2);
    expect(w.tl()[1]?.text).toContain("try X");
    expect(w.get(id).deadline_at).toBe(w.clock.now() + 30 * MIN);
  });

  test("with two TL deliveries it stays with the EM, and the digest block lists it", async () => {
    const { w, id } = await escalated(1);
    w.store.countBlockerDelivery(id, "tl");
    answerBlocker(w.store, id, "try X");
    await w.pass(1);
    expect(w.get(id)).toMatchObject({ owner: "em", state: "open" });
    expect(emBlockerLines(w.store).join("\n")).toContain(`blocker ${id} on A-1`);
  });

  test("with the check passing the answer closes it", async () => {
    const { w, id } = await escalated(1);
    w.store.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "c",
      title: "one",
      description: "text",
      saved_at: START,
    });
    w.setOrigin(null);
    answerBlocker(w.store, id, "done");
    await w.pass(1);
    expect(w.get(id).state).toBe("closed");
  });
});

describe("a missed deadline and the bound", () => {
  const exitsOf = (w: ReturnType<typeof world>) =>
    w.store
      .listEvents()
      .filter((e) => e.kind === "session.exit" && JSON.stringify(e).includes("blocker-deadline"));
  const missedOf = (w: ReturnType<typeof world>) =>
    w.store.listEvents().filter((e) => e.kind === "blocker.missed");

  test("a missed deadline escalates to the EM at once and starts or stops no session", async () => {
    const w = world();
    const b = w.open();
    await w.pass(0);
    await w.pass(31);
    expect(w.spawned).toEqual([]);
    expect(w.get(b.id)).toMatchObject({
      owner: "em",
      tl_deliveries: 1,
      em_deliveries: 1,
    });
    expect(w.get(b.id).deadline_at).toBe(w.clock.now() + 24 * 60 * MIN);
    expect(w.fake.comments.at(-1)?.body).toContain("the TL missed the deadline");
    expect(w.fake.comments).toHaveLength(1);
    expect(w.em()).toHaveLength(1);
    expect(w.tl()).toHaveLength(1);
    expect(missedOf(w)).toHaveLength(1);
    expect(exitsOf(w)).toEqual([]);
  });

  test("a blocker closed before the deadline causes no escalation and no spawn", async () => {
    const w = world();
    const b = w.open();
    await w.pass(0);
    w.store.closeBlocker(b.id, "check passes", "tl-fix");
    await w.pass(40);
    expect(w.spawned).toEqual([]);
    expect(w.em()).toHaveLength(0);
    expect(missedOf(w)).toHaveLength(0);
  });

  test("two blockers of one project that miss together both escalate in one pass", async () => {
    const w = world();
    const older = w.open("A-1");
    const newer = w.open("A-2");
    await w.pass(0);
    await w.pass(31);
    expect(w.spawned).toEqual([]);
    expect(w.get(older.id)).toMatchObject({ owner: "em", state: "open" });
    expect(w.get(newer.id)).toMatchObject({ owner: "em", state: "open" });
    expect(w.em()).toHaveLength(2);
  });

  test("a failed comment keeps the blocker with the TL, with one miss event, and the retry escalates once", async () => {
    const w = world();
    const b = w.open();
    await w.pass(0);
    w.fake.failOps.add("comment");
    await w.pass(31);
    for (let i = 0; i < 5; i++) await w.pass(1);
    expect(w.get(b.id)).toMatchObject({ owner: "tl:p", state: "open" });
    expect(missedOf(w)).toHaveLength(1);
    expect(w.em()).toHaveLength(0);
    w.fake.failOps.delete("comment");
    await w.pass(1);
    expect(w.get(b.id)).toMatchObject({ owner: "em", state: "open" });
    expect(w.em()).toHaveLength(1);
    for (let i = 0; i < 10; i++) await w.pass(1);
    await w.pass(24 * 60);
    expect(missedOf(w)).toHaveLength(1);
    expect(w.em()).toHaveLength(1);
    expect(w.tl()).toHaveLength(1);
    expect(w.spawned).toEqual([]);
  });

  test("a fixture blocker that misses its deadline is not escalated and starts no session", async () => {
    const w = world();
    w.store.appendEvent("card.created", { card: "A-2", actor: "verifier" });
    const b = w.open("A-2");
    expect(b.fixture).toBe(1);
    await w.pass(0);
    await w.pass(31);
    expect(w.get(b.id)).toMatchObject({ owner: "tl:p", state: "open" });
    expect(w.em()).toHaveLength(0);
    expect(w.spawned).toEqual([]);
  });

  test("escalated, answered, missed: back with the EM, no restart, no message, listed in the digest", async () => {
    const w = world();
    const b = w.open();
    await w.pass(0);
    await escalateBlocker(w.store, w.fake, b.id, "r", { by: "tl:p" });
    answerBlocker(w.store, b.id, "try");
    await w.pass(1);
    const sent = [w.tl().length, w.em().length];
    await w.pass(31);
    expect(w.spawned).toEqual([]);
    expect(w.get(b.id)).toMatchObject({
      owner: "em",
      state: "open",
      tl_deliveries: 2,
      em_deliveries: 1,
    });
    expect([w.tl().length, w.em().length]).toEqual(sent);
    expect(emBlockerLines(w.store).join("\n")).toContain("TL failure");
  });

  const errorsOf = (w: ReturnType<typeof world>) =>
    w.store
      .listEvents()
      .filter((e) => e.kind === "tick.error" && JSON.stringify(e).includes('"escalate"'));
  const kindOf = (w: ReturnType<typeof world>, kind: string) =>
    w.store.listEvents().filter((e) => e.kind === kind);

  test("escalated, answered, given back, missed again: 3 passes write no escalate error", async () => {
    const w = world();
    const b = w.open();
    await escalateBlocker(w.store, w.fake, b.id, "r", { by: "tl:p" });
    answerBlocker(w.store, b.id, "try");
    await w.pass(1);
    expect(w.get(b.id)).toMatchObject({ owner: "tl:p", tl_deliveries: 1, em_deliveries: 1 });
    await w.pass(31);
    await w.pass(1);
    await w.pass(1);
    expect(errorsOf(w)).toHaveLength(0);
    expect(w.get(b.id)).toMatchObject({ owner: "em", state: "open", em_deliveries: 1 });
    expect(kindOf(w, "blocker.tl-failure")).toHaveLength(1);
  });

  test("a TL blocker with no EM delivery that misses is escalated once; the guard still refuses a repeat", async () => {
    const w = world();
    const b = w.open();
    await w.pass(0);
    await w.pass(31);
    await w.pass(1);
    expect(errorsOf(w)).toHaveLength(0);
    expect(kindOf(w, "blocker.escalated")).toHaveLength(1);
    expect(w.get(b.id)).toMatchObject({ owner: "em" });
    const again = await escalateBlocker(w.store, w.fake, b.id, "r", { by: "tl:p" });
    expect(again).toMatchObject({ ok: false });
    expect(JSON.stringify(again)).toContain("was already escalated to the EM");
  });

  test("a third TL delivery and a second EM delivery are refused in code", () => {
    const w = world();
    const b = w.open();
    w.store.countBlockerDelivery(b.id, "tl");
    w.store.countBlockerDelivery(b.id, "tl");
    expect(() => w.store.countBlockerDelivery(b.id, "tl")).toThrow();
    w.store.countBlockerDelivery(b.id, "em");
    expect(() => w.store.countBlockerDelivery(b.id, "em")).toThrow();
  });
});
