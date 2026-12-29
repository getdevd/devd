/**
 * A ready-state card can start only when its latest spec review is a PASS. One without it is a
 * card to groom: the idle-TL wake does not offer it as ready, and it does not count towards the
 * ready floor.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import { evidenceBinding } from "../../../src/core/spec-evidence.ts";
import { Store } from "../../../src/core/store.ts";
import { TICK_READS_PER_PASS, TickCalls } from "../../../src/tick/calls.ts";
import { saveDeferred } from "../../../src/tick/fair.ts";
import { connectionOf, type SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { wakeIdleTl, wakeReadyLow } from "../../../src/tick/tl-wake.ts";
import { messagesOfKind } from "../../helpers/alarm-messages.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { GROOMED } from "../../helpers/tl-wake-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];
const IDLE: readonly Record<string, unknown>[] = [];
const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const READY = (card: string) =>
  `devd tick: worker w1 has a free slot and ${card} is ready with no Engineer. Spawn it, or park it with the reason so the tick stops naming it: devd card park ${card} --reason "<why>".`;
const GROOM = (card: string) =>
  `devd tick: worker w1 has a free slot and ${card} needs grooming: it has no passed spec review. Groom it, or park it with the reason so the tick stops naming it: devd card park ${card} --reason "<why>".`;

/** An idle TL of project `p`, one worker with one free slot, and an empty board. */
function world(tick?: NonNullable<Config["tick"]>) {
  const dir = tempDir();
  mkdirSync(dir, { recursive: true });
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
    projects: { p: { repo: "/r", connection: "c" } },
    machines: {
      hq: { slots: 4 },
      w1: { slots: 6, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
    },
    ...(tick === undefined ? {} : { tick }),
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "tl-p",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/r",
    status: "running",
    started_at: 1,
  });
  store.setIdleSince("tl-p", NOW - 120_000);
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const told: string[][] = [];
  const ids: number[] = [];
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: factory,
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    seams: { spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    failed: false,
    tally: newTally(),
    tell: async (argv: readonly string[]) => {
      told.push([...argv]);
      // A stored row gives the wake an id, so it orders against the ready-low messages.
      ids.push(
        store.addMessage({
          kind: "session-tell",
          type: "message",
          from: "tick",
          to: argv[1] ?? "",
          text: argv[2] ?? "",
        }),
      );
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  /** Adds the card's next spec review row; `text` is the reviewed description. */
  const review = (card: string, verdict: "PASS" | "FAIL", text = GROOMED) => {
    store.addSpecReview({
      card_id: card,
      round: store.specReviewsForCard(card).length + 1,
      verdict,
      reply: "",
      draft_sha256: sha(text),
      draft: null,
    });
    seedSpecState(store, card, verdict, text, fake.cards.get(card)?.title);
  };
  /** The wake texts and the stored ready-low messages, in the order they were stored. */
  const texts = () =>
    [
      ...told.map((t, i) => ({ id: ids[i] ?? 0, text: t[2] ?? "" })),
      ...messagesOfKind(store, "ready-low", "tl:p").map((m) => ({ id: m.id, text: m.text })),
    ]
      .sort((a, b) => a.id - b.id)
      .map((t) => t.text);
  return { ctx, store, fake, told, clock, review, texts };
}

describe("the idle-TL wake offers only a spec-PASS ready card as ready", () => {
  test("of two ready cards the wake names the one with a latest PASS, not the first in rank", async () => {
    const w = world();
    w.fake.put("A-1", "Todo", "first, no review", "", { rank: 1 });
    w.fake.put("A-2", "Todo", "second, passed", "", { rank: 2 });
    w.review("A-2", "PASS");
    expect(w.store.specReviewsForCard("A-1")).toEqual([]);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toEqual([["tell", "tl:p", READY("A-2")]]);
  });

  test("a ready card with no review is named as a card to groom, never to spawn", async () => {
    const w = world();
    w.fake.put("A-1", "Todo", "first, no review", "", { rank: 1 });
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toEqual([["tell", "tl:p", GROOM("A-1")]]);
    expect(w.texts().some((t) => t.includes("Spawn it"))).toBe(false);
  });

  test("a ready card whose latest review is a FAIL after a PASS is a card to groom", async () => {
    const w = world();
    w.fake.put("A-1", "Todo", "regressed", "", { rank: 1 });
    w.review("A-1", "PASS");
    w.review("A-1", "FAIL");
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.texts()).toEqual([GROOM("A-1")]);
  });

  /** Two groom wakes of the project inside the last hour, then one more pass. */
  async function afterTwoGroomWakes(limit: number) {
    const w = world({ groom_wakes_per_hour: limit });
    w.fake.put("A-1", "Todo", "first, no review", "", { rank: 1 });
    await wakeIdleTl(w.ctx, "p", IDLE);
    w.clock.advance(16 * MIN);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.texts()).toEqual([GROOM("A-1"), GROOM("A-1")]);
    w.clock.advance(16 * MIN);
    await wakeIdleTl(w.ctx, "p", IDLE);
    return w.texts().slice(2);
  }

  test("the groom wake of an unreviewed ready card obeys tick.groom_wakes_per_hour", async () => {
    expect(await afterTwoGroomWakes(2)).toEqual([]);
    // The same passes with room under the limit send the wake: the limit held it, nothing else.
    expect(await afterTwoGroomWakes(3)).toEqual([GROOM("A-1")]);
  });
});

describe("wakeReadyLow counts only spec-PASS ready cards", () => {
  const SIX = ["A-1", "A-2", "A-3", "A-4", "A-5", "A-6"];
  const target = {
    origin: "https://review.example.org",
    credential_file: "/credentials/reader",
    access_identity: "reader",
  };
  const scoped = { repo: "/r", connection: "c", spec: { evidence: { staging: target } } };

  test("an external tracker edit invalidates readiness before the saved text changes", async () => {
    const w = world({ ready_floor: 1 });
    const ctx = {
      ...w.ctx,
      config: {
        ...w.ctx.config,
        projects: { p: scoped },
      },
    };
    w.fake.put("A-1", "Todo", "Card", `${GROOMED}\n## Notes\n\noriginal`, {
      projectId: "p",
      projectName: "p",
    });
    const attempt = w.store.startSpecEvidenceAttempt({
      card: "A-1",
      project: "p",
      environment: "staging",
      binding: evidenceBinding(target),
      draft_sha256: sha(`${GROOMED}\n## Notes\n\noriginal`),
    });
    w.review("A-1", "PASS", `${GROOMED}\n## Notes\n\noriginal`);
    w.store.linkSpecEvidenceReview(attempt.id, 1);
    await wakeReadyLow(ctx, "p");
    expect(w.texts()).toEqual([]);

    w.fake.put("A-1", "Todo", "Card", `${GROOMED}\n## Notes\n\nedited`, {
      projectId: "p",
      projectName: "p",
    });
    await wakeReadyLow(ctx, "p");
    expect(w.texts()[0]).toContain("ready-low: 0 ready, floor 1");
    expect(w.texts()[0]).toContain("Groom in this order: A-1.");
    expect(w.store.specReviewsForCard("A-1").at(-1)?.verdict).toBe("PASS");
  });

  test("shared tracker wakes use current membership and only suppress the current project's FAIL", async () => {
    const w = world({ ready_floor: 1 });
    const calls = new TickCalls(w.clock);
    const ctx = { ...w.ctx, calls, tracker: calls.tracker(w.ctx.tracker) };
    const legacy = { repo: "/r", connection: "c" };
    w.fake.put("A-1", "Todo", "Transferred", GROOMED, { projectId: "other", projectName: "other" });
    w.fake.put("A-2", "Todo", "Local backlog", GROOMED, { projectId: "p", projectName: "p" });
    for (const { card, former, current } of [
      { card: "A-3", former: "p", current: "other" },
      { card: "A-4", former: "other", current: "p" },
    ]) {
      w.fake.put(card, "In Progress", "Transferred while stopped", GROOMED, {
        projectId: current,
        projectName: current,
      });
      w.store.insertSession({
        session_id: `previous-${card}`,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project: former,
        machine: "w1",
        runtime: "claude",
        handle: "h",
        cwd: "/r",
        status: "gone",
        started_at: NOW - 2 * MIN,
      });
      w.store.appendEvent("session.exit", { session: `previous-${card}`, at: NOW - MIN });
    }
    w.review("A-1", "PASS", "draft");
    const legacyCtx = { ...ctx, config: { ...ctx.config, projects: { p: legacy, other: scoped } } };
    await wakeIdleTl(legacyCtx, "p", IDLE);
    expect(w.texts()).toEqual([GROOM("A-2")]);

    const previous = w.store.startSpecEvidenceAttempt({
      card: "A-2",
      project: "other",
      environment: "staging",
      binding: evidenceBinding(target),
      draft_sha256: sha(GROOMED),
    });
    w.review("A-2", "FAIL", "draft");
    w.store.linkSpecEvidenceReview(previous.id, 1);
    const scopedCtx = { ...ctx, config: { ...ctx.config, projects: { p: scoped, other: scoped } } };
    await wakeReadyLow(scopedCtx, "p");
    expect(w.texts()[1]).toContain("ready-low: 0 ready, floor 1");
    expect(w.texts()[1]).toContain("Groom in this order: A-2.");
  });

  test("the idle wake keeps its verified pick when later cards must wait for their read", async () => {
    const w = world();
    for (const id of ["A-1", "A-2"]) {
      w.fake.put(id, "Todo", id, GROOMED, { projectId: "p", projectName: "p" });
      const attempt = w.store.startSpecEvidenceAttempt({
        card: id,
        project: "p",
        environment: "staging",
        binding: evidenceBinding(target),
        draft_sha256: sha(GROOMED),
      });
      w.review(id, "PASS", GROOMED);
      w.store.linkSpecEvidenceReview(attempt.id, 1);
    }
    const pass = (calls: TickCalls) => ({
      ...w.ctx,
      calls,
      tracker: calls.tracker(w.ctx.tracker),
      config: { ...w.ctx.config, projects: { p: scoped } },
    });
    const calls = new TickCalls(w.clock);
    const ctx = pass(calls);
    const open = connectionOf(ctx, "p");
    if (open === null) throw new Error("missing fixture connection");
    for (let n = 1; n < TICK_READS_PER_PASS; n++) await open.tracker.card(LinearId.parse("A-1"));
    await wakeIdleTl(ctx, "p", IDLE);
    expect(w.texts()[0]).toBe(READY("A-1"));
    expect(w.fake.calls.filter((call) => call.op === "card")).toHaveLength(TICK_READS_PER_PASS);
    expect(calls.deferred).toEqual(["A-2"]);
    saveDeferred(ctx, calls);

    await wakeIdleTl(pass(new TickCalls(w.clock)), "p", IDLE);
    expect(w.fake.calls.filter((call) => call.op === "card")[TICK_READS_PER_PASS]).toEqual({
      op: "card",
      id: "A-2",
    });
    expect(w.texts()).toEqual([READY("A-1"), READY("A-2")]);
  });

  test("a missing current read cannot turn a scoped ready count into a shortage", async () => {
    const w = world({ ready_floor: 2 });
    const ctx = { ...w.ctx, config: { ...w.ctx.config, projects: { p: scoped } } };
    for (const id of ["A-1", "A-2"])
      w.fake.put(id, "Todo", id, GROOMED, { projectId: "p", projectName: "p" });
    const attempt = w.store.startSpecEvidenceAttempt({
      card: "A-1",
      project: "p",
      environment: "staging",
      binding: evidenceBinding(target),
      draft_sha256: sha(GROOMED),
    });
    w.review("A-1", "PASS", "draft");
    w.store.linkSpecEvidenceReview(attempt.id, 1);
    const read = w.fake.card.bind(w.fake);
    w.fake.card = async (id) =>
      id === "A-1" ? err({ kind: "request-failed", detail: "could not read A-1" }) : read(id);
    await wakeReadyLow(ctx, "p");
    expect(w.texts()).toEqual([]);
    w.fake.card = async (id) => {
      const detail = await read(id);
      if (id !== "A-1" || !detail.ok) return detail;
      return ok({ ...detail.value, project: null, projectId: null, projectMissing: true });
    };
    await wakeReadyLow(ctx, "p");
    expect(w.texts()).toEqual([]);
    w.fake.card = read;
    await wakeReadyLow(ctx, "p");
    expect(w.texts()[0]).toContain("ready-low: 1 ready, floor 2");
    expect(w.texts()[0]).toContain("Groom in this order: A-2.");
  });

  test("six ready cards, one passed, empty backlog: one message names the five others in list order", async () => {
    const w = world({ ready_floor: 5 });
    for (const [i, id] of SIX.entries()) w.fake.put(id, "Todo", id, GROOMED, { rank: i });
    w.review("A-3", "PASS");
    await wakeReadyLow(w.ctx, "p");
    expect(w.texts()).toHaveLength(1);
    expect(w.texts()[0]).toContain("ready-low: 1 ready, floor 5");
    expect(w.texts()[0]).toContain("Groom in this order: A-1, A-2, A-4, A-5.");
    expect(w.texts()[0]).not.toContain("A-3");
  });

  test("a ready card whose latest review is a FAIL of its current text is not named", async () => {
    const w = world({ ready_floor: 5 });
    for (const [i, id] of SIX.entries())
      w.fake.put(id, "Todo", id, id === "A-4" ? `${GROOMED}\n## Notes\n\nreviewed` : GROOMED, {
        rank: i,
      });
    w.review("A-3", "PASS");
    w.review("A-4", "FAIL", `${GROOMED}\n## Notes\n\nreviewed`);
    await wakeReadyLow(w.ctx, "p");
    expect(w.texts()).toHaveLength(1);
    expect(w.texts()[0]).toContain("ready-low: 1 ready, floor 5");
    expect(w.texts()[0]).toContain("Groom in this order: A-1, A-2, A-5, A-6.");
    expect(w.texts()[0]).not.toContain("A-4");
  });

  test("a failed review of an older text does not hide the card", async () => {
    const w = world({ ready_floor: 5 });
    for (const [i, id] of SIX.entries())
      w.fake.put(id, "Todo", id, id === "A-4" ? `${GROOMED}\n## Notes\n\nnew` : GROOMED, {
        rank: i,
      });
    w.review("A-3", "PASS");
    w.review("A-4", "FAIL", `${GROOMED}\n## Notes\n\nreviewed`);
    await wakeReadyLow(w.ctx, "p");
    expect(w.texts()).toHaveLength(1);
    expect(w.texts()[0]).toContain("Groom in this order: A-1, A-2, A-4, A-5.");
  });
});

describe("tl-wake.ts source", () => {
  const text = readFileSync(join(import.meta.dir, "../../../src/tick/tl-wake.ts"), "utf8");

  test("imports currentSpecPassed from ./finish.ts", () => {
    const imports = [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.\/finish\.ts";/g)];
    const names = imports.flatMap((m) => (m[1] ?? "").split(",").map((n) => n.trim()));
    expect(names).toContain("currentSpecPassed");
  });

  test("holds no PASS verdict comparison of its own", () => {
    expect(text).toContain("currentSpecPassed(ctx, open, c.id)");
    expect(text.match(/verdict\s*[!=]==?\s*["'`]PASS["'`]/g) ?? []).toEqual([]);
    expect(text.match(/["'`]PASS["'`]\s*[!=]==?/g) ?? []).toEqual([]);
  });
});
