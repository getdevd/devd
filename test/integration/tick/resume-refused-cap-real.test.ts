/** A real store and tick pass: the machine refuses every resume, and the tick stops after 3. */
import { expect, test } from "bun:test";
import { capRig, SESSION } from "../../helpers/resume-cap-rig.ts";

// The first pass clears the stop and makes the first resume; the fourth is held by the cap.
test("4 passes past each backoff give 3 starts, 3 refusals and one blocker", async () => {
  const r = await capRig();
  for (let i = 0; i < 4; i++) await r.pass();
  expect(r.starts).toHaveLength(3);
  expect(r.store.resumeBackoff(SESSION)?.refusals).toBe(3);
  const errors = r.store
    .eventsOfKind("tick.error")
    .filter((e) => String(e.data.error).includes("the session ended within 3 s of starting"));
  expect(errors.length).toBeGreaterThanOrEqual(3);
  const blockers = r.blockers();
  expect(blockers).toHaveLength(1);
  expect(blockers[0]?.cause).toContain(SESSION);
});
