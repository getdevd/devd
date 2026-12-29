/** What the ending-event table never closes. */
import { describe, expect, test } from "bun:test";
import { CardId } from "../../../src/core/ids.ts";
import { blockerPass } from "../../../src/tick/blocker-pass.ts";
import { endsWorld, MIN } from "../../helpers/blocker-ends.ts";

describe("blocker ending guards", () => {
  test("need, owner-held, no event, outside Done and an old session stay open", async () => {
    const w = endsWorld();
    w.session("AGX-5", "old");
    w.clock.advance(MIN);
    w.done("AGX-1", "done");
    w.done("AGX-2", "done");
    w.done("AGX-3", "done");
    w.store.recordLanding(CardId.parse("AGX-3"), "a".repeat(40));
    const stay = [
      w.open("AGX-1", "need.key", { kind: "need" }),
      w.open("AGX-2", "admit.no-spec-pass", { holder: "owner" }),
      w.open("AGX-4", "pmv.cause-invalid"),
      w.open("AGX-3", "admit.no-spec-pass"),
      w.open("AGX-5", "card-failed.spawn"),
    ];
    const closes = w.open("AGX-6", "pmv.report-invalid");
    w.clock.advance(MIN);
    w.verdict("AGX-6");
    await blockerPass(w.ctx);
    for (const b of stay) expect(w.store.getBlocker(b.id)?.state).not.toBe("closed");
    expect(w.store.getBlocker(closes.id)?.state).toBe("closed");
  });

  test("an unaccepted outside Done still lets a later spec PASS close a spec blocker", async () => {
    const w = endsWorld();
    w.done("AGX-1", "done");
    w.store.recordLanding(CardId.parse("AGX-1"), "b".repeat(40));
    const b = w.open("AGX-1", "spec-review.origin");
    w.clock.advance(MIN);
    w.specPass("AGX-1");
    await blockerPass(w.ctx);
    expect(w.store.getBlocker(b.id)).toMatchObject({
      state: "closed",
      closing_fact: "ending event: spec-pass",
    });
  });
});
