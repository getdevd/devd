/** A stored FAIL ends the open wait of the Engineer, so the send-back resumes it. */
import { describe, expect, test } from "bun:test";
import { resumeAfterVerification } from "../../../src/tick/rules.ts";
import { verifyLanded } from "../../../src/tick/verify-landed.ts";
import { C1, NOW, world } from "../../helpers/verify-landed-world.ts";

const stopWith = (condition: { kind: string; ref: string }) => {
  const w = world();
  const id = w.engineer();
  w.land(C1);
  const stop = w.store.appendEvent("tick.wait-stop", {
    session: id,
    card: "A-1",
    project: "p",
    until: null,
    reason: "waiting for the verdict",
    rule: "waiting",
    condition,
    started: NOW - 60_000,
  });
  w.store.recordSessionExit(id, null);
  w.report(C1, "FAIL");
  return { w, id, stop };
};

describe("the send-back of a FAIL verdict with an open wait stop", () => {
  const cases: [string, { kind: string; ref: string }][] = [
    ["a time in the future", { kind: "time", ref: String(NOW / 1000 + 7_200) }],
    ["a deploy on a name that is no project", { kind: "deploy", ref: "hq@7b4eeaa5" }],
  ];
  for (const [name, condition] of cases) {
    test(`closes the stop of ${name}, resumes once and records the send-back`, async () => {
      const { w, id, stop } = stopWith(condition);
      await verifyLanded(w.ctx, "p", (at, s, message) =>
        resumeAfterVerification(w.ctx, at, s, message),
      );
      const closed = w.store.eventsOfKind("tick.stop-closed");
      expect(closed).toHaveLength(1);
      expect(closed[0]?.data).toMatchObject({ stop, reason: "verdict-fail" });
      expect(w.runner.resumes).toEqual([id]);
      expect(w.store.cardEventsOfKind("A-1", "verify.sent-back")).toHaveLength(1);
      // A second pass resumes nothing more.
      await verifyLanded(w.ctx, "p", (at, s, message) =>
        resumeAfterVerification(w.ctx, at, s, message),
      );
      expect(w.runner.resumes).toEqual([id]);
      expect(w.store.eventsOfKind("tick.stop-closed")).toHaveLength(1);
    });
  }
});
