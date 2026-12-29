import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { admitRefusal } from "../../../src/sessions/admit.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

function world() {
  const clock = new FakeClock(1000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const row: { role: "engineer"; card_id: string; project: string } = {
    role: "engineer",
    card_id: "A-1",
    project: "p1",
  };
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
  const review = (verdict: "PASS" | "FAIL", draft: string) => {
    store.addSpecReview({
      card_id: "A-1",
      round: store.specReviewsForCard("A-1").length + 1,
      verdict,
      reply: `VERDICT: ${verdict}`,
      draft,
      draft_sha256: createHash("sha256").update(draft).digest("hex"),
    });
    seedSpecState(store, "A-1", verdict, draft);
  };
  state("In Progress");
  text("old");
  return {
    store,
    state,
    text,
    review,
    run: (action: "spawn" | "resume") => admitRefusal(action, row, { store }),
  };
}

test("a resume ignores a stale PASS; a spawn is refused for it", () => {
  const w = world();
  w.review("PASS", "old");
  w.text("edited");
  expect(w.run("resume")).toBeNull();
  expect(w.run("spawn")?.code).toBe("no-spec-pass");
});

test("a resume ignores a FAIL review; a spawn is refused for it", () => {
  const w = world();
  w.review("FAIL", "old");
  expect(w.run("resume")).toBeNull();
  expect(w.run("spawn")?.code).toBe("no-spec-pass");
});

test("a resume of a landed, a closed and a parked card is still refused", () => {
  const w = world();
  w.review("PASS", "old");
  w.store.appendEvent("card.parked", { card: "A-1", project: "p1", reason: "hold", by: "em-1" });
  expect(w.run("resume")?.code).toBe("parked");
  w.store.appendEvent("card.unparked", { card: "A-1", project: "p1", by: "em-1" });
  w.store.recordLanding(CardId.parse("A-1"), "a".repeat(40));
  w.state("In Review");
  expect(w.run("resume")?.code).toBe("landed");
});

test("a resume of a Done or Canceled card with no landing is still refused", () => {
  for (const name of ["Done", "Canceled"]) {
    const w = world();
    w.review("PASS", "old");
    w.state(name);
    expect(w.run("resume")?.code).toBe("landed");
  }
});
