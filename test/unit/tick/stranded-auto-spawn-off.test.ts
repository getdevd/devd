/** A started issue with no session row gets a named blocker when automatic start is off. */
import { expect, test } from "bun:test";
import { addOwnerNeed } from "../../../src/core/owner-need.ts";
import { fillStranded } from "../../../src/tick/finish.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import { world } from "../../helpers/tl-wake-world.ts";

test("one blocker names the auto_spawn setting and a second pass adds none", async () => {
  const w = world();
  w.fake.put("A-1", "In Progress");
  w.fake.put("A-2", "In Review");
  w.fake.put("A-3", "Todo");
  const ctx = {
    ...w.ctx,
    config: { ...w.config, projects: { p: { repo: "/r", connection: "c" } } },
  };
  await fillStranded(ctx, "p");
  await fillStranded(ctx, "p");
  const blockers = w.store.eventsOfKind("tick.blocker");
  expect(blockers.map((e) => e.data.card).sort()).toEqual(["A-1", "A-2"]);
  for (const b of blockers) expect(String(b.data.evidence)).toContain("tick.auto_spawn");
});

test("an owner-held issue gets no blocker and a missing TL names itself", async () => {
  const w = world();
  w.fake.put("A-1", "In Progress");
  w.fake.put("A-2", "In Progress");
  w.fake.put("A-3", "In Review");
  for (const id of ["A-1", "A-2", "A-3"]) specPass(w.store, id, "");
  addOwnerNeed(w.store, {
    card: "A-2",
    what: "hold",
    env: null,
    machine: "hq",
    project: "p",
    by: "owner",
  });
  const ctx = {
    ...w.ctx,
    config: {
      ...w.config,
      tick: { auto_spawn: true },
      projects: { p: { repo: "/r", connection: "c" } },
    },
  };
  await fillStranded(ctx, "p");
  const blockers = w.store.eventsOfKind("tick.blocker");
  // The first issue meets the failed admission; the one after it gets the same gate when the pass stops.
  expect(blockers.map((e) => [e.data.card, String(e.data.evidence).slice(0, 14)])).toEqual([
    ["A-1", "the project ha"],
    ["A-3", "the project ha"],
  ]);
});
