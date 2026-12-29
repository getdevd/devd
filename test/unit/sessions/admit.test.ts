import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { recordOverride } from "../../../src/flow/accept.ts";
import { admit } from "../../../src/sessions/admit.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

function world() {
  const clock = new FakeClock(1000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const row: { role: "engineer"; card_id: string } = { role: "engineer", card_id: "A-1" };
  const state = (name: string) =>
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("A-1"),
      state_id: name,
      state_name: name,
      title: "fixture",
      url: "",
      refreshed_at: clock.now(),
    });
  const text = (description: string) =>
    store.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "c",
      title: "fixture",
      description,
      saved_at: clock.now(),
    });
  const review = (verdict: "PASS" | "FAIL", draft = "current") => {
    store.addSpecReview({
      card_id: "A-1",
      round: store.specReviewsForCard("A-1").length + 1,
      verdict,
      reply: `VERDICT: ${verdict}`,
      draft,
      draft_sha256: createHash("sha256").update(draft).digest("hex"),
    });
    // A review applies to the stored text only; a draft that is another text sets no state.
    if (store.latestCardText("A-1")?.description === draft) seedSpecState(store, "A-1", verdict);
  };
  state("Todo");
  text("current");
  return {
    store,
    row,
    state,
    text,
    review,
    run: (action: "spawn" | "resume" = "resume") => admit(action, row, { store }),
  };
}

test("the card's own stage holds landed work until it is explicitly reopened", () => {
  const w = world();
  w.review("PASS");
  w.store.recordLanding(CardId.parse("A-1"), "a".repeat(40));
  for (const state of ["In Review", "Done", "Canceled"]) {
    w.state(state);
    expect(w.run()).not.toBeNull();
  }
  for (const state of ["Todo", "Ready", "In Progress"]) {
    w.state(state);
    expect(w.run()).toBeNull();
  }
});

test("a spawn requires a review of the current text; a resume does not", () => {
  const w = world();
  expect(w.run()).toBeNull();
  expect(w.run("spawn")).toContain("spec review");
  w.review("PASS");
  expect(w.run("spawn")).toBeNull();
  w.review("FAIL");
  expect(w.run()).toBeNull();
  expect(w.run("spawn")).toContain("spec review");
  w.review("PASS");
  w.text("changed");
  expect(w.run()).toBeNull();
  expect(w.run("spawn")).toContain("spec review");
  w.review("PASS", "changed");
  expect(w.run("spawn")).toBeNull();
});

test("a resume never needs a spec review, on a worker or on headquarters; a spawn still does", () => {
  const w = world();
  const worker = { store: w.store, config: { hq: { host: "hq", user: "u", key: "/k" } } };
  expect(admit("resume", w.row, worker)).toBeNull();
  expect(admit("spawn", w.row, worker)).toContain("spec review");
  expect(w.run()).toBeNull();
});

test("an earlier override never admits a new request, but this request can carry a reasoned decision", () => {
  const w = world();
  w.state("Done");
  recordOverride(w.store, "A-1", "c", "cli", "earlier request", "resume");
  expect(w.run()).not.toBeNull();
  expect(
    admit("resume", w.row, { store: w.store }, { actor: "cli", reason: "this request" }),
  ).toBeNull();
});

test("a mismatched review names the description-only recovery command without accepting display text", () => {
  const w = world();
  w.review("PASS", "A-1  Backlog  fixture  project: p  milestone: m\n\ncurrent");
  const refusal = w.run("spawn");
  expect(refusal).toContain("devd review spec --card A-1");
  expect(refusal).toContain("stored description");
  w.review("PASS", "current");
  expect(w.run("spawn")).toBeNull();
  w.text("changed acceptance");
  expect(w.run("spawn")).not.toBeNull();
});

test("a park holds a manual spawn and resume in its project until it is lifted", () => {
  const w = world();
  w.review("PASS");
  const parked = { ...w.row, project: "p1" };
  const run = (action: "spawn" | "resume", row: Parameters<typeof admit>[1] = parked) =>
    admit(action, row, { store: w.store });
  expect(run("spawn")).toBeNull();
  w.store.appendEvent("card.parked", { card: "A-1", project: "p1", reason: "hold", by: "em-1" });
  const actions: ("spawn" | "resume")[] = ["spawn", "resume"];
  for (const action of actions) {
    const refused = run(action);
    expect(refused).toContain("card A-1 is parked in project p1 by em-1");
    expect(refused).toContain("devd card unpark A-1 --project p1");
    expect(refused).toContain("--override --reason");
  }
  // A park of one project does not hold the card in another, and a row with no project is not held.
  expect(run("spawn", { ...w.row, project: "p2" })).toBeNull();
  expect(run("resume", w.row)).toBeNull();
  // A reasoned decision of this request passes the park.
  expect(
    admit("spawn", parked, { store: w.store }, { actor: "operator", reason: "owner said go" }),
  ).toBeNull();
  w.store.appendEvent("card.unparked", { card: "A-1", project: "p1", by: "em-1" });
  expect(run("spawn")).toBeNull();
  expect(run("resume")).toBeNull();
});
