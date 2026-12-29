/** A send-back that is held leaves one record with its reason, with or without a stop. */
import { expect, test } from "bun:test";
import { resumeAfterVerification } from "../../../src/tick/rules.ts";
import { verifyLanded } from "../../../src/tick/verify-landed.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

test("a send-back held after a FAIL reset its give-up writes one hold for each reason in three passes", async () => {
  const w = world();
  const id = crypto.randomUUID();
  // The worktree path of the Engineer is gone and the tick gave up resuming it. The FAIL resets the
  // give-up, the resume is refused for the missing path, and the backoff holds the later passes.
  w.store.insertSession({
    session_id: id,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: id,
    cwd: "/nonexistent/devd-send-back-hold",
    status: "running",
    started_at: 1_000,
  });
  w.runner.status_.set(id, "running");
  w.land(C1);
  w.store.recordSessionExit(id, null);
  w.store.appendEvent("resume.gave-up", { session: id, reason: "worktree missing" });
  w.report(C1, "FAIL");
  for (let i = 0; i < 3; i++)
    await verifyLanded(w.ctx, "p", (at, s, message) =>
      resumeAfterVerification(w.ctx, at, s, message),
    );
  const held = w.store.eventsOfKind("tick.resume-held");
  expect(held).toHaveLength(2);
  expect(held.map((e) => e.data)).toMatchObject([
    { stop: null, session: id, card: "A-1", why: "resume-refused" },
    { stop: null, session: id, card: "A-1", why: "resume-backoff" },
  ]);
  expect(w.runner.resumes).toEqual([]);
  expect(w.store.cardEventsOfKind("A-1", "verify.sent-back")).toHaveLength(0);
});
