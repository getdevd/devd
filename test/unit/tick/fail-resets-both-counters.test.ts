import { expect, test } from "bun:test";
import { C1, C2, world } from "../../helpers/verify-landed-world.ts";

const refuse = (w: ReturnType<typeof world>, id: string, n: number) => {
  for (let i = 0; i < n; i++) w.store.recordResumeRefusal(id, "the session did not resume: x");
};

for (const giveUp of [true, false]) {
  test(`a FAIL resets a row of 3 refusals once for each landing (give-up: ${giveUp})`, async () => {
    const w = world();
    const id = w.engineer();
    w.store.recordSessionExit(id, null);
    refuse(w, id, 3);
    if (giveUp) for (let i = 0; i < 3; i++) w.store.recordWorktreeMissing(id, 3, "gone", "t");
    expect(w.store.resumeGaveUp(id)).toBe(giveUp);
    w.land(C1);
    w.report(C1, "FAIL");
    await w.run();
    expect(w.store.resumeBackoff(id)).toBeNull();
    expect(w.store.resumeGaveUp(id)).toBe(false);
    expect(w.resumed).toHaveLength(1);

    // Three more refusals for the same landing commit are not reset.
    refuse(w, id, 3);
    await w.run();
    expect(w.store.resumeBackoff(id)?.refusals).toBe(3);

    // A FAIL of a new landing is reset once.
    w.land(C2);
    w.report(C2, "FAIL");
    await w.run();
    expect(w.store.resumeBackoff(id)).toBeNull();
    expect(w.resumed).toHaveLength(2);
  });
}
