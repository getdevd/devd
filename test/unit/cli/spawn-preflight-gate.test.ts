/**
 * The gate of a card's first Engineer start reads the newest pre-launch result of the card's
 * current text. Later starts of the card, and a card that is not Todo, pass it.
 */
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { preflightGate } from "../../../src/cli/spawn.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { describeSpawnError } from "../../../src/sessions/spawn.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const TEXT =
  "## Acceptance criteria\n\nC1 | kind: pre-merge | run: `test -f ./nope` | assert: one\n   run: `test -f ./nope`\n   pass: ok\n";
const hash = (t: string) => createHash("sha256").update(t).digest("hex").slice(0, 12);

function rig(state = "Todo") {
  const w = world();
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  fake.put("B-1", state, "T", TEXT);
  const deps = { env: w.ctx.env, tracker: fakeFactory({ c: fake }).factory };
  const gate = (override: string | null = null) =>
    preflightGate(w.ctx.config, w.store, deps, "/nonexistent", {
      project: "p",
      card: LinearId.parse("B-1"),
      override,
    })();
  const result = (verdict: string, text = TEXT) =>
    w.store.appendEvent("preflight.result", {
      card: "B-1",
      hash: hash(text),
      project: "p",
      verdict,
    });
  return { w, gate, result };
}

test("a first start with no result is refused as not checked yet", async () => {
  const r = rig();
  const why = await r.gate();
  expect(why).toContain("preflight not checked yet");
  expect(describeSpawnError({ kind: "preflight", detail: why ?? "" })).toContain("preflight");
});

test("access, passes and died refuse; ready and no-checks start", async () => {
  for (const verdict of ["access", "passes", "died"]) {
    const r = rig();
    r.result(verdict);
    expect(await r.gate()).toContain(`preflight ${verdict}`);
  }
  for (const verdict of ["ready", "no-checks"]) {
    const r = rig();
    r.result(verdict);
    expect(await r.gate()).toBeNull();
  }
});

test("a result of an older text counts as no result", async () => {
  const r = rig();
  r.result("ready", `${TEXT}old\n`);
  expect(await r.gate()).toContain("not checked yet");
});

test("an override starts the card and records the verdict it passed", async () => {
  const r = rig();
  r.result("access");
  expect(await r.gate("the owner said go")).toBeNull();
  const [e] = r.w.store.eventsOfKind("spawn.preflight-override");
  expect(e?.data).toMatchObject({ card: "B-1", reason: "the owner said go", verdict: "access" });
});

test("a card with an Engineer row or a landing, or not Todo, is not gated", async () => {
  const withRow = rig();
  withRow.w.store.insertSession({
    session_id: "s1",
    name: "eng:B-1",
    role: "engineer",
    card_id: "B-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "s1",
    cwd: "/w",
    status: "gone",
    started_at: 1,
  });
  expect(await withRow.gate()).toBeNull();
  const landed = rig();
  landed.w.store.appendEvent("card.landed", {
    card: "B-1",
    connection: "c",
    seq: 1,
    commit: C1,
    repos: [],
  });
  expect(await landed.gate()).toBeNull();
  expect(await rig("In Progress").gate()).toBeNull();
});
