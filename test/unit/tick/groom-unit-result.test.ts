import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LinearId } from "../../../src/core/ids.ts";
import type { GroomReview, GroomSeams } from "../../../src/tick/groom-state.ts";
import { readGroom, sha256 } from "../../../src/tick/groom-state.ts";
import { CARD_TEXT, groomRig } from "../../helpers/groom-rig.ts";
import { quiet } from "../../helpers/groom-units.ts";

const loadUnit = () => import("../../../src/tick/groom-unit.ts").catch(() => null);
const EDITED = CARD_TEXT.replace("Check it.", "Check it twice.");
const FINDINGS = "VERDICT: FAIL\n- [high] C1 is vague";
const PASS: GroomReview = {
  kind: "PASS",
  round: 1,
  findings: "VERDICT: PASS",
  sha: sha256(CARD_TEXT),
  tokens: { input: 10, output: 2 },
  cost: 0.25,
};
const FAIL: GroomReview = { ...PASS, kind: "FAIL", findings: FINDINGS };

const edits = (w: Awaited<ReturnType<typeof groomRig>>) =>
  w.fakes.get("p")?.calls.filter((c) => c.op === "updateCard") ?? [];
const text = (w: Awaited<ReturnType<typeof groomRig>>) => w.fakes.get("p")?.descriptions.get("P-1");
const state = (w: Awaited<ReturnType<typeof groomRig>>) => readGroom(w.store, "p");

/** A reviewer that answers the scripted reviews in order, then PASS. */
const script = (reviews: GroomReview[]): Partial<GroomSeams> => ({
  review: async () => reviews.shift() ?? PASS,
});

describe("a unit result is applied once", () => {
  test("a review PASS is applied once, and a later pass applies nothing", async () => {
    const mod = await loadUnit();
    expect(mod?.unitName).toBeDefined();
    const w = await groomRig({ seams: script([PASS]) });
    await quiet(w.ctx, w.pass);
    expect(w.steps()).toEqual(["pick", "review", "move"]);
    expect(state(w)).toMatchObject({
      reviews: 1,
      input_tokens: 10,
      output_tokens: 2,
      cost_usd: 0.25,
    });
    expect(
      w.store
        .eventsOfKind("groom.step")
        .every((e) => e.data.step !== "review" || typeof e.data.unit === "string"),
    ).toBe(true);
    expect(existsSync(w.units.launches[0]?.dir ?? "")).toBe(false);
    await w.pass();
    await w.pass();
    expect(w.steps()).toEqual(["pick", "review", "move"]);
    expect(state(w)?.reviews).toBe(1);
    expect(w.units.launches).toHaveLength(1);
  });

  test("a review of text that is no longer the card text is discarded and the new text is reviewed", async () => {
    const w = await groomRig({
      seams: script([{ ...PASS, sha: sha256("an older text") }, PASS]),
    });
    await w.pass();
    await w.units.settle();
    await w.pass();
    // Nothing was applied: no review step, the card stays in the backlog, and no card was edited.
    expect(w.steps()).toEqual(["pick"]);
    expect(edits(w)).toHaveLength(0);
    expect(w.fakes.get("p")?.cards.get("P-1")?.state.name).toBe("Backlog");
    expect(existsSync(w.units.launches[0]?.dir ?? "")).toBe(false);
  });

  test("a write result that passes its check makes one edit and one save, and no second writer unit", async () => {
    const w = await groomRig({
      seams: {
        ...script([FAIL, PASS]),
        write: async (input) => ({ ok: true, title: input.title, text: EDITED }),
      },
    });
    await quiet(w.ctx, w.pass);
    await quiet(w.ctx, w.pass);
    await quiet(w.ctx, w.pass);
    expect(edits(w)).toHaveLength(1);
    expect(w.steps().filter((s) => s === "save")).toHaveLength(1);
    expect(w.steps().filter((s) => s === "write")).toHaveLength(1);
    expect(text(w)).toBe(EDITED);
    const phases = w.units.launches.map((l) => l.args.includes("--property=RuntimeMaxSec=300"));
    expect(phases.filter(Boolean)).toHaveLength(1);
  });

  test("a crash after the edit and before the state save ends with one edit and one save", async () => {
    const w = await groomRig({
      seams: {
        ...script([FAIL, PASS]),
        write: async (input) => ({ ok: true, title: input.title, text: EDITED }),
      },
    });
    const real = w.store.atomically.bind(w.store);
    let crashed = false;
    w.store.atomically = <T>(fn: () => T): T => {
      // The first write after the tracker holds the new text is the one that stores the steps.
      if (!crashed && text(w) === EDITED) {
        crashed = true;
        throw new Error("crash after the edit");
      }
      return real(fn);
    };
    for (let i = 0; i < 8; i++) {
      await w.pass();
      await w.units.settle();
    }
    expect(crashed).toBe(true);
    expect(edits(w)).toHaveLength(1);
    expect(w.steps().filter((s) => s === "save")).toHaveLength(1);
    expect(state(w)?.writer_rounds).toBe(1);
  });

  test("a refused write makes no edit and counts its round", async () => {
    const w = await groomRig({
      seams: {
        ...script([FAIL, FAIL, FAIL, FAIL]),
        write: async (input) => ({ ok: true, title: input.title, text: "" }),
      },
    });
    await quiet(w.ctx, w.pass);
    await quiet(w.ctx, w.pass);
    await quiet(w.ctx, w.pass);
    expect(edits(w)).toHaveLength(0);
    expect(state(w)?.writer_rounds).toBeGreaterThanOrEqual(1);
    const written = w.store.eventsOfKind("groom.step").filter((e) => e.data.step === "write");
    expect(written.length).toBeGreaterThanOrEqual(1);
    expect(written[0]?.data.check).toBe("the output is empty");
    expect(text(w)).toBe(CARD_TEXT);
  });

  test("an edit by a person while the writer ran is kept, and one stale step is written", async () => {
    const PERSON = CARD_TEXT.replace("Do it.", "Do it differently.");
    const w = await groomRig({
      seams: {
        ...script([FAIL]),
        write: async (input) => {
          await w.fakes.get("p")?.updateCard(trackerCard(), { description: PERSON });
          return { ok: true, title: input.title, text: EDITED };
        },
      },
    });
    const before = edits(w).length;
    await quiet(w.ctx, w.pass);
    await quiet(w.ctx, w.pass);
    await w.pass();
    const mine = edits(w).slice(before);
    // The one call is the person's own edit; devd made none.
    expect(mine).toHaveLength(1);
    expect(text(w)).toBe(PERSON);
    expect(w.steps().filter((s) => s === "stale")).toHaveLength(1);
    expect(w.steps()).not.toContain("save");
  });
});

describe("a classifier failure", () => {
  test("counts one failure and does not review the text again", async () => {
    let reviews = 0;
    const w = await groomRig({
      seams: {
        review: async () => {
          reviews++;
          return FAIL;
        },
        classify: async () => ({ ok: false, reason: "classifier down" }),
      },
    });
    for (let i = 0; i < 6; i++) {
      await w.pass();
      await w.units.settle();
    }
    expect(reviews).toBe(1);
    expect(state(w)?.failures).toBeGreaterThanOrEqual(1);
  });
});

describe("a title-only edit while the writer ran", () => {
  test("the stale round counts, nothing is saved and the groom ends", async () => {
    const w = await groomRig({
      seams: {
        ...script([FAIL, PASS]),
        write: async (input) => {
          await w.fakes
            .get("p")
            ?.updateCard(trackerCard(), { title: "a new title", description: CARD_TEXT });
          return { ok: true, title: input.title, text: EDITED };
        },
      },
    });
    for (let i = 0; i < 4; i++) await quiet(w.ctx, w.pass);
    expect(w.steps().filter((s) => s === "stale")).toHaveLength(1);
    expect(w.steps()).toContain("ended");
    expect(w.steps().slice(0, w.steps().indexOf("ended"))).not.toContain("save");
  });
});

const trackerCard = () => LinearId.parse("P-1");

describe("a unit that died", () => {
  async function waiting() {
    const w = await groomRig({ runUnits: false });
    await w.pass();
    const launch = w.units.launches[0];
    if (launch === undefined) throw new Error("no unit launched");
    w.units.states.set(launch.unit, "dead");
    return { w, launch };
  }

  test("a unit that is not found is counted dead at 61 s, not at 59 s", async () => {
    const { w, launch } = await waiting();
    w.clock.advance(59_000);
    await w.pass();
    expect(state(w)?.failures).toBe(0);
    expect(existsSync(launch.dir)).toBe(true);
    expect(w.units.launches).toHaveLength(1);
    w.clock.advance(2_000);
    await w.pass();
    expect(state(w)?.failures).toBe(1);
    expect(existsSync(launch.dir)).toBe(false);
    await w.pass();
    expect(w.units.launches).toHaveLength(2);
    expect(w.units.launches[1]?.unit).toBe(launch.unit);
  });

  test("a unit with an unknown state is waited for", async () => {
    const { w, launch } = await waiting();
    w.units.states.set(launch.unit, "unknown");
    w.clock.advance(61_000);
    await w.pass();
    expect(state(w)?.failures).toBe(0);
    expect(existsSync(launch.dir)).toBe(true);
  });

  test("a result written between the first read and the state query is applied", async () => {
    const { w, launch } = await waiting();
    w.units.onActive = () => {
      writeFileSync(
        join(launch.dir, "result.json"),
        JSON.stringify({ ok: true, phase: "review", review: PASS }),
      );
    };
    w.clock.advance(61_000);
    await w.pass();
    expect(state(w)?.failures).toBe(0);
    expect(w.steps()).toContain("review");
  });

  test("a result with ok false and a result that does not parse each cost one failure", async () => {
    const { w, launch } = await waiting();
    writeFileSync(join(launch.dir, "result.json"), JSON.stringify({ ok: false, reason: "down" }));
    await w.pass();
    expect(state(w)?.failures).toBe(1);
    expect(existsSync(launch.dir)).toBe(false);
    await w.pass();
    const again = w.units.launches[1];
    expect(again?.dir).toBe(launch.dir);
    writeFileSync(join(launch.dir, "result.json"), "{not json");
    await w.pass();
    expect(state(w)?.failures).toBe(2);
  });

  test("the third failure ends the groom as exit (c) once", async () => {
    const { w, launch } = await waiting();
    for (let i = 0; i < 3; i++) {
      mkdirSync(launch.dir, { recursive: true });
      writeFileSync(join(launch.dir, "result.json"), JSON.stringify({ ok: false, reason: "down" }));
      await w.pass();
    }
    expect(state(w)?.status).toBe("closed");
    expect(w.store.eventsOfKind("groom.exit")).toHaveLength(1);
    rmSync(launch.dir, { recursive: true, force: true });
  });
});
