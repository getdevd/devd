import { expect, setDefaultTimeout, test } from "bun:test";
import { engineerRepo } from "../../helpers/engineer-repo.ts";

// A ship call has a 30 s deadline it never reaches here: each refuses before git work or the
// gate. The longest test chain is three ship calls, 90 s, plus the start's git work (under
// 15 s). The budget in the manifest and the timeout below stay above that sum.
setDefaultTimeout(110_000);

test("ship refuses after a brief when the card changed, until the Engineer reads it", async () => {
  const t = await engineerRepo();
  await t.spawn("A-1");
  // Straight after the brief, an unchanged card passes the stale check.
  const fresh = await t.cli(["ship", "A-1", "--project", "p1"], t.worktree("A-1"));
  expect(fresh.out).not.toContain("card show");
  expect(fresh.out).toContain("devd verify");
  const state = t.tracker.cards.get("A-1")?.state.name ?? "";
  t.tracker.put("A-1", state, "Greet the user", "The app greets the user by first name.");
  const wt = t.worktree("A-1");
  const refused = await t.cli(["ship", "A-1", "--project", "p1"], wt);
  expect(refused.code).toBe(1);
  expect(refused.out).toContain("devd card show A-1 --body");
  const id = t.db((s) => s.listSessions().find((r) => r.card_id === "A-1")?.session_id ?? "");
  const shown = await t.cli(["card", "show", "A-1", "--body", "--project", "p1"], wt, {
    DEVD_SESSION_ID: id,
    DEVD_SESSION_SECRET: "test-secret",
  });
  expect(shown.code).toBe(0);
  // The read cleared it: the call now stops at the next gate, not at the stale card.
  const next = await t.cli(["ship", "A-1", "--project", "p1"], wt);
  expect(next.out).not.toContain("card show");
  expect(next.out).toContain("devd verify");
});
