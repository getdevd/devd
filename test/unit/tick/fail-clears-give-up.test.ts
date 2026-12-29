import { expect, test } from "bun:test";
import { C1, C2, world } from "../../helpers/verify-landed-world.ts";

/** A gone Engineer of card A-1 on worker w1 that devd gave up on after three refused resumes. */
function givenUp(w: ReturnType<typeof world>): string {
  const id = crypto.randomUUID();
  w.store.insertSession({
    session_id: id,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "w1",
    runtime: "fake",
    handle: id,
    cwd: "/gone",
    status: "gone",
    started_at: 1_000,
  });
  giveUp(w, id);
  return id;
}

function giveUp(w: ReturnType<typeof world>, id: string): void {
  for (let i = 0; i < 3; i++) w.store.recordWorktreeMissing(id, 3, "worktree is missing", "t");
  expect(w.store.resumeGaveUp(id)).toBe(true);
}

const resets = (w: ReturnType<typeof world>) => w.store.eventsOfKind("resume.reset");

test("a FAIL clears the give-up of a worker session once and sends the card back", async () => {
  const w = world();
  const id = givenUp(w);
  w.land(C1);
  w.report(C1, "FAIL");
  await w.run();
  expect(resets(w)).toHaveLength(1);
  expect(resets(w)[0]?.data).toMatchObject({ session: id, card: "A-1", commit: C1 });
  expect(w.store.resumeGaveUp(id)).toBe(false);
  expect(w.resumed).toHaveLength(1);
});

test("a second give-up for the same commit is not reset", async () => {
  const w = world();
  const id = givenUp(w);
  w.land(C1);
  w.report(C1, "FAIL");
  await w.run();
  giveUp(w, id);
  await w.run();
  expect(resets(w)).toHaveLength(1);
  expect(w.store.resumeGaveUp(id)).toBe(true);
});

test("a new landing with a FAIL is reset once more", async () => {
  const w = world();
  const id = givenUp(w);
  w.land(C1);
  w.report(C1, "FAIL");
  await w.run();
  giveUp(w, id);
  w.clock.advance(1_000);
  w.land(C2);
  w.shown.body = C2;
  w.clock.advance(1_000);
  w.report(C2, "FAIL");
  await w.run();
  await w.run();
  expect(resets(w)).toHaveLength(2);
  expect(resets(w)[1]?.data).toMatchObject({ commit: C2 });
});
