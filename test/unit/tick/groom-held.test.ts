/**
 * A groom model call that meets a usage limit is a wait: the unit result carries `limited`, the
 * groom adds no failure and no writer round, and its age counts from the call.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TickCalls } from "../../../src/tick/calls.ts";
import { groomPass } from "../../../src/tick/groom.ts";
import type { GroomSeams } from "../../../src/tick/groom-state.ts";
import {
  GROOM_MAX_AGE_MS,
  type GroomReview,
  readGroom,
  sha256,
} from "../../../src/tick/groom-state.ts";
import { readResult, runGroomUnit } from "../../../src/tick/groom-unit.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { CARD_TEXT, groomRig } from "../../helpers/groom-rig.ts";
import { tempDir } from "../../helpers/tmp.ts";

const LIMIT = "You've hit your limit ∙ resets 3pm (UTC)";
const MINUTE = 60_000;
const FAIL: GroomReview = {
  kind: "FAIL",
  round: 1,
  findings: "VERDICT: FAIL\n- [high] C1 is vague",
  sha: sha256(CARD_TEXT),
};
const limitedReview: GroomReview = { kind: "limited", reason: `review exit 6: ${LIMIT}` };
const state = (w: Awaited<ReturnType<typeof groomRig>>) => readGroom(w.store, "p");
const exits = (w: Awaited<ReturnType<typeof groomRig>>) =>
  w.store.eventsOfKind("groom.exit").map((e) => e.data.exit);

const seams = (over: Partial<GroomSeams>): GroomSeams => ({
  review: async () => FAIL,
  classify: async () => ({ ok: true, twoGoals: false, goalQuestion: false }),
  write: async () => ({ ok: false, reason: "no writer" }),
  readFile: async () => null,
  ...over,
});

/** Runs one unit on a fresh directory and reads its result. */
async function unitResult(
  input: Record<string, unknown>,
  over: Partial<GroomSeams>,
): Promise<ReturnType<typeof readResult>> {
  const dir = join(tempDir(), "unit");
  mkdirSync(dir);
  writeFileSync(
    join(dir, "input.json"),
    JSON.stringify({ project: "p", card: "P-1", findings: "- [high] C1 is vague", ...input }),
  );
  await runGroomUnit(dir, seams(over));
  return readResult(dir);
}

describe("a unit result that met a usage limit", () => {
  test("a review with a held reviewer is limited", async () => {
    const res = await unitResult({ phase: "review" }, { review: async () => limitedReview });
    expect(res).toMatchObject({ ok: false, limited: true });
  });

  test("a classifier call before a write is limited", async () => {
    let writes = 0;
    const res = await unitResult(
      { phase: "write", classify: true, title: "t", text: CARD_TEXT },
      {
        classify: async () => ({ ok: false, reason: LIMIT, limited: true }),
        write: async () => {
          writes++;
          return { ok: false, reason: "x" };
        },
      },
    );
    expect(res).toMatchObject({ ok: false, limited: true });
    expect(writes).toBe(0);
  });

  test("a writer call is limited", async () => {
    const res = await unitResult(
      { phase: "write", title: "t", text: CARD_TEXT },
      { write: async () => ({ ok: false, reason: LIMIT, limited: true }) },
    );
    expect(res).toMatchObject({ ok: false, limited: true });
  });

  test("a writer call that fails for another reason is not limited", async () => {
    const res = await unitResult(
      { phase: "write", title: "t", text: CARD_TEXT },
      { write: async () => ({ ok: false, reason: "down" }) },
    );
    expect(res).toMatchObject({ ok: false });
    expect(res !== "none" && res !== "bad" && "limited" in res).toBe(false);
  });
});

describe("the groom on limited results", () => {
  test("three limited reviews add no failure and no writer round, and the groom stays open", async () => {
    let calls = 0;
    const w = await groomRig({
      seams: {
        review: async () => {
          calls++;
          return limitedReview;
        },
      },
    });
    for (let i = 0; i < 7; i++) {
      await w.pass();
      await w.units.settle();
    }
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(state(w)).toMatchObject({ status: "open", failures: 0, writer_rounds: 0 });
    expect(exits(w)).toEqual([]);
  });

  test("three limited writer calls add no failure and no writer round", async () => {
    let writes = 0;
    const w = await groomRig({
      seams: {
        review: async () => FAIL,
        write: async () => {
          writes++;
          return { ok: false, reason: LIMIT, limited: true };
        },
      },
    });
    for (let i = 0; i < 12; i++) {
      await w.pass();
      await w.units.settle();
    }
    expect(writes).toBeGreaterThanOrEqual(3);
    expect(state(w)).toMatchObject({ status: "open", failures: 0, writer_rounds: 0 });
    expect(exits(w)).toEqual([]);
  });

  test("a classifier limit after a failed review is a wait", async () => {
    let reviews = 0;
    let writes = 0;
    let held = true;
    const w = await groomRig({
      seams: {
        review: async () => {
          reviews++;
          return FAIL;
        },
        classify: async () =>
          held
            ? { ok: false, reason: LIMIT, limited: true }
            : { ok: true, twoGoals: false, goalQuestion: false },
        write: async () => {
          writes++;
          return { ok: false, reason: "no writer" };
        },
      },
    });
    for (let i = 0; i < 12; i++) {
      await w.pass();
      await w.units.settle();
    }
    expect(reviews).toBe(1);
    expect(state(w)).toMatchObject({ status: "open", failures: 0, writer_rounds: 0 });
    expect(exits(w)).toEqual([]);
    expect(w.store.eventsOfKind("blocker.open")).toEqual([]);
    held = false;
    await w.pass();
    await w.units.settle();
    await w.pass();
    expect(reviews).toBe(1);
    expect(writes).toBe(1);
  });

  test("limited results over 3 hours leave the groom open", async () => {
    const w = await groomRig({ seams: { review: async () => limitedReview } });
    for (let i = 0; i < 4; i++) {
      await w.pass();
      await w.units.settle();
      w.clock.advance(50 * MINUTE);
      await w.pass();
    }
    expect(state(w)?.status).toBe("open");
    expect(exits(w)).toEqual([]);
  });

  test("a limited result collected after more than an hour leaves the groom open", async () => {
    const w = await groomRig({ seams: { review: async () => limitedReview } });
    await w.pass();
    await w.units.settle();
    w.clock.advance(61 * MINUTE);
    // A pass of its own: the call budget of the first one counts from the old time.
    const fake = w.fakes.get("p");
    if (fake === undefined) throw new Error("no fake");
    const calls = new TickCalls(w.clock);
    const { factory } = fakeFactory({ "c-p": fake });
    await groomPass({ ...w.ctx, calls, tracker: calls.tracker(factory) }, "p");
    expect(state(w)).toMatchObject({ status: "open", failures: 0 });
    expect(exits(w)).toEqual([]);
  });

  test("a groom with no limited result that is 61 minutes old exits as spec-cap", async () => {
    const w = await groomRig({ runUnits: false });
    await w.pass();
    w.clock.advance(61 * MINUTE);
    expect(61 * MINUTE).toBeGreaterThanOrEqual(GROOM_MAX_AGE_MS);
    // A pass of its own: the call budget of the first one counts from the old time.
    const fake = w.fakes.get("p");
    if (fake === undefined) throw new Error("no fake");
    const calls = new TickCalls(w.clock);
    const { factory } = fakeFactory({ "c-p": fake });
    await groomPass({ ...w.ctx, calls, tracker: calls.tracker(factory) }, "p");
    expect(exits(w)).toEqual(["spec-cap"]);
  });

  test("three results that are not limited still exit as spec-cap", async () => {
    const w = await groomRig({
      seams: { review: async () => ({ kind: "error", reason: "the review failed" }) },
    });
    for (let i = 0; i < 8; i++) {
      await w.pass();
      await w.units.settle();
    }
    expect(exits(w)).toEqual(["spec-cap"]);
  });
});
