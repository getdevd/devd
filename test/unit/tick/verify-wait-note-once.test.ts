import { expect, test } from "bun:test";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const notes = (w: ReturnType<typeof world>) =>
  w.store
    .eventsOfKind("tick.deferral")
    .filter((e) => e.data.card === "A-1" && String(e.data.error).includes(" waits for "));

test("a steady wait leaves one note until its text changes or a verifier started", async () => {
  const w = world();
  w.engineer();
  w.land(C1);
  let why: string | null = "card A-1 waits for B-1 (In Progress)";
  const real = w.ctx.seams.spawn;
  Object.assign(w.ctx.seams, {
    spawn: async (argv: string[], repo: string) =>
      why === null
        ? real(argv, repo)
        : { exitCode: 1, stdout: "", stderr: `devd spawn: refused: ${why}; nothing was created\n` },
  });
  for (let pass = 0; pass < 5; pass++) await w.run();
  expect(w.errors()).toHaveLength(0);
  expect(notes(w)).toHaveLength(1);
  why = "card A-1 waits for B-2 (In Progress)";
  await w.run();
  expect(notes(w)).toHaveLength(2);
  await w.run();
  expect(notes(w)).toHaveLength(2);
  // The wait clears and a verifier starts; its process ends and the card waits again.
  why = null;
  await w.run();
  const started = w.store.runningSessions().filter((r) => r.verifier === true);
  expect(started).toHaveLength(1);
  for (const r of started)
    w.store.recordSessionExit(r.session_id, "stop", "test", { actor: "test", reason: "ended" });
  why = "card A-1 waits for B-2 (In Progress)";
  await w.run();
  expect(notes(w)).toHaveLength(3);
});
