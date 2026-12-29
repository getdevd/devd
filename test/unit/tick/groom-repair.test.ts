import { beforeEach, describe, expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { cardEdit, typedRefusal } from "../../../src/core/refusal.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { blockerPass } from "../../../src/tick/blocker-pass.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { groomPass } from "../../../src/tick/groom.ts";
import type { WriterInput } from "../../../src/tick/groom-state.ts";
import {
  GROOM_MAX_AGE_MS,
  type GroomReview,
  type GroomSeams,
  readGroom,
  sha256,
} from "../../../src/tick/groom-state.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { groomRig } from "../../helpers/groom-rig.ts";
import { quiet } from "../../helpers/groom-units.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";

const TEXT = "## What\n\nDo it.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Check it.\n";
const FIXED = `${TEXT}C2 | kind: unit | assert: Check it twice.\n`;
const FINDING = "origin: the card names a file that is not there";

const REFUSED = typedRefusal(
  "origin",
  "spec-review.origin",
  cardEdit("Add a second criterion."),
  FINDING,
  "a card that names real files",
  "devd review spec",
);
type Rig = Awaited<ReturnType<typeof groomRig>>;

/** The writer adds one criterion; the origin recheck holds only for a text that has it. */
function repairRig(seams: Partial<GroomSeams> = {}) {
  return groomRig({
    tick: { ready_floor: 1 },
    noCard: ["p"],
    seams: {
      write: async (input) => {
        written.push(input);
        return { ok: true, title: input.title, text: FIXED };
      },
      ...seams,
    },
  });
}

const written: WriterInput[] = [];

/** The review of the current card text always fails. */
function failReviews(rig: Rig): void {
  Object.assign(rig.seams, {
    review: async (card: string): Promise<GroomReview> => ({
      kind: "FAIL",
      round: 1,
      findings: FINDING,
      sha: sha256(rig.fakes.get("p")?.descriptions.get(card) ?? ""),
    }),
  });
}

/** Puts a card in `state` and opens a spec review blocker of the TL for it. */
function plant(rig: Rig, state: string, cause = "spec-review.origin", card = "P-2") {
  rig.fakes.get("p")?.put(card, state, `card ${card}`, TEXT, {
    projectId: "P-p",
    milestone: "M1",
    milestoneOrder: 1,
    rank: 1,
  });
  // The fake tracker gives a Todo card a PASS; a card with a repairable blocker has none for its text.
  seedSpecState(rig.store, card, "FAIL");
  Object.assign(rig.ctx.seams, {
    originCheck: async (_c: string, _p: string, text: string) =>
      text.includes("Check it twice") ? null : REFUSED,
  });
  return openBlocker(rig.store, {
    card,
    project: "p",
    cause,
    detail: FINDING,
    remedy: cardEdit("Add a second criterion."),
    check: { kind: "origin" },
  }).blocker;
}

const settle = (rig: Rig) => quiet(rig.ctx, () => rig.pass(), "p");
/** The groom alone, with no other rule of the tick (admission would send an edited Todo card back). */
const settleGroom = (rig: Rig) => quiet(rig.ctx, () => groomPass(rig.ctx, "p"), "p");
const stateOf = (rig: Rig, card: string): string | undefined =>
  rig.fakes.get("p")?.cards.get(card)?.state.name;
const toTl = (rig: Rig) => rig.store.eventsOfKind("blocker.delivered");
const picks = (rig: Rig) =>
  rig.store.eventsOfKind("groom.step").filter((e) => e.data.step === "pick");

beforeEach(() => {
  written.length = 0;
});

describe("the groom repairs a card whose spec review blocker asks for an edit", () => {
  test("a Todo card is edited, reviewed, its blocker closes and the TL hears nothing", async () => {
    const rig = await repairRig();
    const blocker = plant(rig, "Todo");
    await settleGroom(rig);
    await blockerPass(rig.ctx);
    expect(written.map((w) => w.text)).toEqual([TEXT]);
    expect(rig.fakes.get("p")?.descriptions.get("P-2")).toBe(FIXED);
    expect(rig.calls.review).toEqual(["P-2"]);
    expect(rig.store.getBlocker(blocker.id)?.state).toBe("closed");
    expect(toTl(rig)).toEqual([]);
    expect(picks(rig).map((e) => [e.data.source, e.data.blocker])).toEqual([
      ["repair", blocker.id],
    ]);
    // The edit sent the ready card to the backlog (as every edit does); the promote rule returned it.
    expect(stateOf(rig, "P-2")).toBe("Todo");
    expect(readGroom(rig.store, "p")?.status).toBe("closed");
  });

  test("through the whole tick a Todo card ends in Todo with its blocker closed", async () => {
    const rig = await repairRig();
    const blocker = plant(rig, "Todo");
    await settle(rig);
    await blockerPass(rig.ctx);
    expect(stateOf(rig, "P-2")).toBe("Todo");
    expect(rig.store.getBlocker(blocker.id)?.state).toBe("closed");
    expect(toTl(rig)).toEqual([]);
  });

  test("the writer gets the text of the blocker as its findings", async () => {
    const rig = await repairRig();
    plant(rig, "Backlog");
    await settle(rig);
    const findings = written.map((w) => w.findings).join("\n");
    expect(findings).toContain(FINDING);
    expect(findings).toContain("Add a second criterion.");
  });

  test("a corrected Backlog card keeps its stage", async () => {
    const rig = await repairRig();
    plant(rig, "Backlog");
    await settle(rig);
    expect(rig.steps()).toContain("kept");
    expect(rig.steps()).not.toContain("move");
  });

  test("a card that is not repairable is not picked", async () => {
    const rig = await repairRig();
    // A blocker the TL was given, the symptom cause, a card with an Engineer and a card in progress.
    const given = plant(rig, "Todo", "spec-review.origin", "P-2");
    rig.store.countBlockerDelivery(given.id, "tl");
    plant(rig, "Todo", "spec-review.symptom", "P-3");
    plant(rig, "Todo", "spec-review.removal", "P-4");
    rig.store.insertSession({
      session_id: "e-4",
      name: "eng:P-4",
      role: "engineer",
      card_id: "P-4",
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: 1,
    });
    plant(rig, "In Progress", "spec-review.unchanged", "P-5");
    await rig.pass();
    expect(picks(rig)).toEqual([]);
    expect(written).toEqual([]);
  });

  test("deliverFirst skips the blocker while the groom is open", async () => {
    const rig = await repairRig();
    failReviews(rig);
    const blocker = plant(rig, "Backlog");
    await rig.pass();
    expect(readGroom(rig.store, "p")?.status).toBe("open");
    await blockerPass(rig.ctx);
    expect(toTl(rig)).toEqual([]);
    expect(rig.store.getBlocker(blocker.id)?.tl_deliveries).toBe(0);
    // A blocker of the same card that the writer cannot repair keeps its delivery.
    const symptom = openBlocker(rig.store, {
      card: "P-2",
      project: "p",
      cause: "spec-review.symptom",
      detail: "symptom: the card has no query",
      remedy: cardEdit("Write a Symptom section."),
      check: { kind: "holder-answer" },
    }).blocker;
    await blockerPass(rig.ctx);
    expect(rig.store.getBlocker(symptom.id)?.tl_deliveries).toBe(1);
    expect(rig.store.getBlocker(blocker.id)?.tl_deliveries).toBe(0);
  });
});

describe("the caps of the repair groom", () => {
  test("after 3 writer rounds that fail review one spec-cap record goes to the TL and the blocker is delivered once", async () => {
    let n = 0;
    const rig = await repairRig();
    failReviews(rig);
    // Each round writes a new text.
    Object.assign(rig.seams, {
      write: async (input: WriterInput) => ({
        ok: true,
        title: input.title,
        text: `${TEXT}C${n + 2} | kind: unit | assert: Round ${++n}.\n`,
      }),
    });
    const blocker = plant(rig, "Backlog");
    await settle(rig);
    expect(n).toBe(3);
    await blockerPass(rig.ctx);
    await blockerPass(rig.ctx);
    const exits = rig.store.eventsOfKind("groom.exit");
    expect(exits.map((e) => e.data.exit)).toEqual(["spec-cap"]);
    expect(toTl(rig).length).toBe(1);
    expect(rig.store.getBlocker(blocker.id)?.tl_deliveries).toBe(1);
  });

  test("a repair groom older than 1 hour exits as spec-cap, and the same text is not picked again", async () => {
    const rig = await repairRig({ write: async () => ({ ok: false, reason: "no writer" }) });
    plant(rig, "Todo");
    await rig.pass();
    expect(readGroom(rig.store, "p")?.status).toBe("open");
    // A pass of its own: the call budget of the first one counts from the old time.
    rig.clock.advance(GROOM_MAX_AGE_MS);
    const fake = rig.fakes.get("p");
    if (fake === undefined) throw new Error("no fake");
    const calls = new TickCalls(rig.clock);
    const { factory } = fakeFactory({ "c-p": fake });
    const later = { ...rig.ctx, calls, tracker: calls.tracker(factory) };
    await groomPass(later, "p");
    expect(readGroom(rig.store, "p")?.status).toBe("closed");
    expect(rig.store.eventsOfKind("groom.exit").map((e) => e.data.exit)).toEqual(["spec-cap"]);
    const picked = picks(rig).length;
    await groomPass(later, "p");
    await groomPass(later, "p");
    expect(picks(rig).length).toBe(picked);
    // A changed text is picked again.
    await rig.fakes
      .get("p")
      ?.updateCard(LinearId.parse("P-2"), { description: `${TEXT}\nMore.\n` });
    await groomPass(later, "p");
    expect(picks(rig).length).toBe(picked + 1);
  });
});
