/** A PASS of the edited text of a card of a listed team moves the card (the real groom). */
import { expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { ChangedCards } from "../../../src/tick/changed-cards.ts";
import { sha256 } from "../../../src/tick/groom-state.ts";
import { tickProject } from "../../../src/tick/pass.ts";
import { buildConnection } from "../../../src/trackers/cards.ts";
import { connectionWithoutProject } from "../../../src/trackers/stage.ts";
import type { Tracker, TrackerFactory } from "../../../src/trackers/tracker.ts";
import type { FakeTracker } from "../../helpers/fake-tracker.ts";
import { groomRig } from "../../helpers/groom-rig.ts";

const MIN = 60_000;
const NEW =
  "## What\n\nDo it, edited.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Check it.\n";

/** The fake tracker, but its change query answers only the teams of the connection it was built for. */
function scoped(fake: FakeTracker, teams: readonly string[]): Tracker {
  return new Proxy(fake, {
    get: (target, prop) => {
      const value = Reflect.get(target, prop);
      if (prop !== "cardsInStates" || typeof value !== "function") {
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (ids: readonly string[], since?: number) => {
        const res = await target.cardsInStates(ids, since);
        if (!res.ok) return res;
        return {
          ...res,
          value: res.value.filter((c) => teams.some((t) => c.id.startsWith(`${t}-`))),
        };
      };
    },
  });
}

test("a PASS of the edited text of an AGX card moves it to Todo, whoever reads first", async () => {
  const { produceRules } = await import("../../../src/tick/rules.ts");
  const w = await groomRig({ projects: ["agx"] });
  const fake = w.fakes.get("agx");
  const conn = w.config.connections?.["c-agx"];
  const project = w.config.projects?.agx;
  if (fake === undefined || conn?.kind !== "linear" || project === undefined)
    throw new Error("rig");
  // The connection's own team is MOX; the project lists MOX and AGX, and the card is AGX-1.
  w.config.connections = { "c-agx": { ...conn, team: "MOX" } };
  w.config.projects = { agx: { ...project, teams: ["MOX", "AGX"], owns: { teams: ["AGX"] } } };
  fake.clock = w.clock;
  const factory: TrackerFactory = (_n, connection) =>
    scoped(fake, connection.kind === "linear" ? (connection.teams ?? [connection.team]) : []);
  const stage = connectionWithoutProject(w.config, "c-agx");
  if (stage === null) throw new Error("no stage connection");

  /** A pass: the stage reads first, then the real groom pass of the project. */
  const pass = async (groom = true): Promise<void> => {
    const calls = new TickCalls(w.clock);
    calls.cardCache = new ChangedCards(w.store, w.clock, w.clock.now());
    const tracker = calls.tracker(factory);
    const first = buildConnection(w.config, stage, w.ctx.env, tracker);
    if (!first.ok) throw new Error("cannot open");
    await first.value.tracker.card(LinearId.parse("AGX-1"));
    if (groom) await tickProject("agx", { ...w.ctx, tracker, calls }, produceRules);
    w.clock.advance(MIN);
  };

  await pass(false);
  // An edit made outside devd, after the first copy was kept.
  await fake.updateCard(LinearId.parse("AGX-1"), { description: NEW });
  w.clock.advance(MIN);
  for (let i = 0; i < 6 && w.fakes.get("agx")?.cards.get("AGX-1")?.state.name === "Backlog"; i++) {
    await pass();
    await w.units.settle();
  }
  expect(w.fakes.get("agx")?.cards.get("AGX-1")?.state.name).toBe("Todo");
  // The first review is of the edited text: no paid review of the old copy is dropped.
  expect(w.steps()).toEqual(["pick", "review", "move"]);
  expect(w.calls.review).toHaveLength(1);
  // The one review is a PASS of the edited text, and the groom read that text, not the old copy.
  const reviewed = w.store.eventsOfKind("groom.step").filter((e) => e.data.step === "review");
  expect(reviewed.map((e) => [e.data.verdict, e.data.sha])).toEqual([["PASS", sha256(NEW)]]);
  expect(fake.descriptions.get("AGX-1")).toBe(NEW);
});
