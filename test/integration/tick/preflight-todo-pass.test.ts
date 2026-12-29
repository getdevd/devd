/**
 * With `tick.preflight_all_paths` a tick pass looks at every Todo card of the project that has a
 * spec PASS or no runnable check, with automatic start off and no free slot, and it leaves the HQ
 * verifier slot to a landed card. The pass is the real rule set over a fake tracker; the launch of
 * the check's unit is a recording seam.
 */
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LinearId } from "../../../src/core/ids.ts";
import { addOwnerNeed, meetOwnerNeed } from "../../../src/core/owner-need.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const RUNS =
  "## Acceptance criteria\n\nC1 | kind: pre-merge | run: `test -f ./nope` | assert: one\n   run: `test -f ./nope`\n   pass: ok\n";
const PROSE =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: run: the page shows the total\n   pass: ok\n";

function rig(on: boolean, slots: number) {
  const w = world();
  const fake = new FakeTracker(STATES);
  Object.assign(w.ctx, { tracker: fakeFactory({ c: fake }).factory });
  const launches: string[] = [];
  Object.assign(w.ctx, {
    preflightSeams: {
      launch: (r: { unit: string }) => {
        launches.push(r.unit);
        return true;
      },
      active: () => true,
    },
  });
  Object.assign(w.ctx.config, { hq_verifier_slots: slots });
  if (on) Object.assign(w.ctx.config.projects?.p ?? {}, { tick: { preflight_all_paths: true } });
  const todo = (id: string, text: string, pass: boolean) => {
    fake.put(id, "Todo", "T", text);
    w.store.saveCardText({
      card_id: LinearId.parse(id),
      connection: "c",
      title: "T",
      description: text,
      saved_at: 2,
    });
    if (pass) {
      w.store.addSpecReview({
        card_id: id,
        round: 1,
        verdict: "PASS",
        reply: "ok",
        draft_sha256: createHash("sha256").update(text).digest("hex"),
        draft: null,
      });
      seedSpecState(w.store, id, "PASS");
    }
  };
  const pass = () => {
    w.ctx.tally = newTally();
    return produceRules("p", w.ctx);
  };
  const started = () => w.store.eventsOfKind("preflight.started").map((e) => e.data.card);
  return { w, fake, todo, pass, started, launches };
}

test("every Todo card with a spec PASS or no check gets a result with automatic start off", async () => {
  const r = rig(true, 2);
  r.todo("B-1", RUNS, true);
  r.todo("C-1", RUNS, true);
  r.todo("D-1", PROSE, false);
  r.todo("E-1", RUNS, false);
  await r.pass();
  expect([...r.started()].sort()).toEqual(["B-1", "C-1"]);
  const results = r.w.store.eventsOfKind("preflight.result");
  expect(results.map((e) => [e.data.card, e.data.verdict, e.data.project])).toEqual([
    ["D-1", "no-checks", "p"],
  ]);
});

test("a card whose run line holds prose only gets no-checks with no spec PASS", async () => {
  const r = rig(true, 2);
  const prose =
    "## Acceptance criteria\n\nC1 | kind: unit | assert: check\n   run: open the page and read it\n   pass: ok\n";
  r.todo("F-1", prose, false);
  await r.pass();
  const results = r.w.store.eventsOfKind("preflight.result");
  expect(results.map((e) => [e.data.card, e.data.verdict])).toEqual([["F-1", "no-checks"]]);
  expect(r.started()).toEqual([]);
});

test("a project with the setting off gets no result and no check", async () => {
  const r = rig(false, 2);
  r.todo("B-1", RUNS, true);
  r.todo("D-1", PROSE, false);
  await r.pass();
  expect(r.started()).toEqual([]);
  expect(r.w.store.eventsOfKind("preflight.result")).toEqual([]);
});

test("a check does not take the slot of a waiting HQ verifier", async () => {
  const r = rig(true, 1);
  // A-1 landed and waits for its verifier; B-1 and C-1 are Todo with a PASS.
  r.w.store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "T",
    description:
      "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live on HQ.\n   host: hq\n   run: x\n   pass: y\n",
    saved_at: 2,
  });
  r.fake.put("A-1", "In Review");
  r.w.land(C1);
  r.w.store.recordSessionExit(r.w.engineer(), null);
  r.todo("B-1", RUNS, true);
  r.todo("C-1", RUNS, true);
  await r.pass();
  expect(r.w.spawned.some((a) => a.includes("--verifier"))).toBe(true);
  expect(r.started()).toEqual([]);
  // The verifier ended with a PASS: no landed card waits, so one check starts.
  const verifier = r.w.store.runningSessions().find((x) => x.verifier === true);
  r.w.store.recordSessionExit(verifier?.session_id ?? "", null);
  r.w.report(C1, "PASS");
  await r.pass();
  expect(r.started()).toHaveLength(1);
});

test("a met need of a kit enters the kit on a pass with no card to check", async () => {
  const r = rig(true, 2);
  const dir = join(String(r.w.ctx.env.HOME), ".devd", "kits");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "k.json"), JSON.stringify({ environment: "k", resources: [] }));
  const id = addOwnerNeed(r.w.store, {
    card: "G-1",
    what: "key",
    env: null,
    machine: "hq",
    project: "p",
    by: "eng",
    kind: "credential",
    resource: "ENG_RES",
    kit: "k",
  });
  meetOwnerNeed(r.w.store, id, "owner");
  Object.assign(r.w.ctx.config.projects?.p ?? {}, { kit: "k" });
  await r.pass();
  const kit = JSON.parse(readFileSync(join(dir, "k.json"), "utf8"));
  expect(kit.resources.map((x: { name: string }) => x.name)).toEqual(["ENG_RES"]);
});
