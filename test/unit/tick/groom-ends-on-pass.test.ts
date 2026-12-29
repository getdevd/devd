import { beforeEach, describe, expect, test } from "bun:test";
import { cardEdit, typedRefusal } from "../../../src/core/refusal.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { groomPass } from "../../../src/tick/groom.ts";
import { readGroom, type WriterInput } from "../../../src/tick/groom-state.ts";
import { groomRig } from "../../helpers/groom-rig.ts";
import { seedSpecState, specPass } from "../../helpers/spec-pass.ts";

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
const written: WriterInput[] = [];

beforeEach(() => {
  written.length = 0;
});

async function rigWith(runUnits: boolean) {
  const rig = await groomRig({
    tick: { ready_floor: 1 },
    noCard: ["p"],
    runUnits,
    seams: {
      write: async (input) => {
        written.push(input);
        return { ok: true, title: input.title, text: FIXED };
      },
    },
  });
  rig.fakes.get("p")?.put("P-2", "Todo", "card P-2", TEXT, {
    projectId: "P-p",
    milestone: "M1",
    milestoneOrder: 1,
    rank: 1,
  });
  seedSpecState(rig.store, "P-2", "FAIL");
  Object.assign(rig.ctx.seams, {
    originCheck: async (_c: string, _p: string, text: string) =>
      text.includes("Check it twice") ? null : REFUSED,
  });
  const blocker = openBlocker(rig.store, {
    card: "P-2",
    project: "p",
    cause: "spec-review.origin",
    detail: FINDING,
    remedy: cardEdit("Add a second criterion."),
    check: { kind: "origin" },
  }).blocker;
  return { rig, blocker };
}

type Rig = Awaited<ReturnType<typeof rigWith>>["rig"];
const pass = (rig: Rig) => groomPass(rig.ctx, "p");
const ended = (rig: Rig) =>
  rig.store.eventsOfKind("groom.step").filter((e) => e.data.step === "ended");
const text = (rig: Rig) => rig.fakes.get("p")?.descriptions.get("P-2");
const engineer = (rig: Rig) =>
  rig.store.insertSession({
    session_id: "e-2",
    name: "eng:P-2",
    role: "engineer",
    card_id: "P-2",
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/r",
    status: "running",
    started_at: 1,
  });
const passed = (rig: Rig) => specPass(rig.store, "P-2", TEXT);

/** The groom has made its first writer call; `done` is true when that unit left its result. */
async function started(done: boolean) {
  const { rig } = await rigWith(done);
  await pass(rig);
  await rig.units.settle();
  expect(readGroom(rig.store, "p")?.status).toBe("open");
  expect(rig.units.launches.length).toBe(1);
  return rig;
}

const reasons: [string, (rig: Rig) => void][] = [
  ["a PASS of the card text", passed],
  ["an Engineer session", engineer],
];

for (const [name, cause] of reasons) {
  describe(`the groom ends on ${name}`, () => {
    for (const done of [false, true]) {
      test(`writer ${done ? "result complete" : "still runs"}`, async () => {
        const rig = await started(done);
        const launches = rig.units.launches.length;
        cause(rig);
        await pass(rig);
        await pass(rig);
        expect(rig.units.launches.length).toBe(launches);
        expect(readGroom(rig.store, "p")?.status).toBe("closed");
        expect(ended(rig).length).toBe(1);
        expect(rig.store.eventsOfKind("groom.exit")).toEqual([]);
        expect(rig.store.eventsOfKind("blocker.delivered")).toEqual([]);
        expect(text(rig)).toBe(TEXT);
      });
    }
  });
}

test("a card with an open blocker and a PASS of its text is not picked", async () => {
  const { rig } = await rigWith(true);
  passed(rig);
  await pass(rig);
  expect(rig.units.launches).toEqual([]);
  expect(rig.store.eventsOfKind("groom.step")).toEqual([]);
  expect(readGroom(rig.store, "p")).toBeNull();
});
