import { describe, expect, test } from "bun:test";
import { type GroomReview, sha256 } from "../../../src/tick/groom-state.ts";
import type { UnitInput } from "../../../src/tick/groom-unit.ts";
import { CARD_TEXT, groomRig } from "../../helpers/groom-rig.ts";

const loadUnit = () => import("../../../src/tick/groom-unit.ts").catch(() => null);
const NAME = /^devd-groom-[0-9a-f]{64}$/;

/** A review that waits until the test releases it, as a model call that takes a long time. */
function blockedReview() {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen: string[] = [];
  const review = async (card: string): Promise<GroomReview> => {
    seen.push(card);
    await gate;
    return {
      kind: "PASS",
      round: 1,
      findings: "VERDICT: PASS",
      sha: sha256(CARD_TEXT),
    };
  };
  return { review, release, seen };
}

describe("the groom starts its model calls as units", () => {
  test("one pass launches one unit for project a and then runs the rules of project b", async () => {
    const mod = await loadUnit();
    expect(mod?.unitName).toBeDefined();
    const blocked = blockedReview();
    const w = await groomRig({
      projects: ["a", "b"],
      noCard: ["b"],
      seams: { review: blocked.review },
      runUnits: false,
    });
    const both = (async () => {
      await w.pass("a");
      await w.pass("b");
    })();
    // The pass of project a must end although its review never answers.
    for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
    try {
      expect(w.store.eventsOfKind("tick.run").map((e) => e.data.project)).toEqual(["a", "b"]);
      expect(blocked.seen).toEqual([]);
      expect(w.units.launches).toHaveLength(1);
      const [launch] = w.units.launches;
      expect(launch?.unit).toMatch(NAME);
      expect(launch?.args).toContain("--unit");
      expect(launch?.args).toContain("--collect");
      expect(launch?.args).toContain("--property=RuntimeMaxSec=600");
    } finally {
      blocked.release();
      await both;
    }
  });

  test("a write unit has 300 s, DEVD_GROOM_RUNTIME_MAX_S replaces both and a bad value is ignored", async () => {
    const mod = await loadUnit();
    expect(mod?.runtimeMaxS).toBeDefined();
    const max = (phase: "review" | "write", set?: string) =>
      mod?.runtimeMaxS(phase, set === undefined ? {} : { DEVD_GROOM_RUNTIME_MAX_S: set });
    expect(max("write")).toBe(300);
    expect(max("review")).toBe(600);
    expect(max("write", "5")).toBe(5);
    expect(max("review", "5")).toBe(5);
    for (const bad of ["0", "abc", "-3", "1.5", ""]) {
      expect(max("write", bad)).toBe(300);
      expect(max("review", bad)).toBe(600);
    }
  });

  test("the launch arguments hold the time limit of the phase and the variable that replaces it", async () => {
    const mod = await loadUnit();
    expect(mod?.launchUnit).toBeDefined();
    const w = await groomRig({ runUnits: false, env: { DEVD_GROOM_RUNTIME_MAX_S: "5" } });
    const input: UnitInput = { project: "p", card: "P-1", phase: "write", findings: "f" };
    expect(mod?.launchUnit(w.ctx, "devd-groom-w", "write", input)).toBe("launched");
    expect(w.units.launches[0]?.args).toContain("--property=RuntimeMaxSec=5");
    const plain = await groomRig({ runUnits: false });
    mod?.launchUnit(plain.ctx, "devd-groom-w", "write", input);
    expect(plain.units.launches[0]?.args).toContain("--property=RuntimeMaxSec=300");
  });
});

describe("a key starts one unit", () => {
  test("a second pass with the unit active launches nothing", async () => {
    const w = await groomRig({ runUnits: false });
    await w.pass();
    expect(w.units.launches).toHaveLength(1);
    w.units.states.set(w.units.launches[0]?.unit ?? "", "live");
    await w.pass();
    await w.pass();
    expect(w.units.launches).toHaveLength(1);
  });

  test("two launches of one key in the same pass make one launch call", async () => {
    const mod = await loadUnit();
    expect(mod?.launchUnit).toBeDefined();
    const w = await groomRig({ runUnits: false });
    const input: UnitInput = { project: "p", card: "P-1", phase: "review", findings: "" };
    const name = mod?.unitName("p", "P-1", "sha", "review", 0) ?? "";
    expect(mod?.launchUnit(w.ctx, name, "review", input)).toBe("launched");
    expect(mod?.launchUnit(w.ctx, name, "review", input)).toBe("exists");
    expect(w.units.launches).toHaveLength(1);
  });

  test("keys that differ in one part give different names", async () => {
    const mod = await loadUnit();
    expect(mod?.unitName).toBeDefined();
    const name = mod?.unitName;
    if (name === undefined) return;
    const names = [
      name("p", "C-1", "s1", "review", 0),
      name("q", "C-1", "s1", "review", 0),
      name("p", "C-2", "s1", "review", 0),
      name("p", "C-1", "s2", "review", 0),
      name("p", "C-1", "s1", "write", 0),
      name("p", "C-1", "s1", "review", 1),
      name("a-b", "c", "s1", "review", 0),
      name("a", "b-c", "s1", "review", 0),
    ];
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(NAME);
  });

  test("off Linux no unit is launched and no groom is started", async () => {
    const w = await groomRig({ runUnits: false });
    Object.assign(w.units, { platform: "darwin" });
    await w.pass();
    expect(w.units.launches).toHaveLength(0);
    expect(w.store.eventsOfKind("groom.state")).toHaveLength(0);
  });
});
