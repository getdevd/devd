/**
 * A card that landed with no PASS verdict keeps its worktree, branch and row, with the branch
 * at the landed commit; a card with a PASS is removed as before.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { doneCard } from "../../../src/sessions/done.ts";
import { CARD, heldWorld } from "../../helpers/held-world.ts";

const done = (w: Awaited<ReturnType<typeof heldWorld>>) =>
  doneCard({ card: CARD, blocked: null, env: {} }, w.deps);

describe("devd done of a held card", () => {
  test("keeps the worktree, the branch at the landed commit, and the row", async () => {
    const w = await heldWorld();
    const res = await done(w);
    expect(res.ok).toBe(true);
    if (!res.ok || res.value.kind !== "done") throw new Error("not done");
    expect(res.value.removed).toBeNull();
    expect(res.value.warnings.join("\n")).toContain("stays open");
    expect(w.store.getSession(w.session)?.status).toBe("gone");
    expect(existsSync(w.path)).toBe(true);
    expect(await w.git("rev-parse", "refs/heads/devd/C-1")).toBe(w.landed);
    expect(await w.head()).toBe(w.landed);
    expect(w.store.worktreesOf("C-1", "hq")).toHaveLength(1);
  });

  const refused = async (
    spoil: (w: Awaited<ReturnType<typeof heldWorld>>) => Promise<void>,
  ): Promise<void> => {
    const w = await heldWorld();
    await spoil(w);
    const before = await w.head();
    const res = await done(w);
    if (!res.ok || res.value.kind !== "done") throw new Error("not done");
    expect(existsSync(w.path)).toBe(true);
    expect(await w.head()).toBe(before);
    expect(res.value.warnings.filter((x) => x.includes(w.path))).toHaveLength(1);
  };

  test("a dirty worktree is kept as it is, with one warning that names it", async () => {
    await refused(async (w) => writeFileSync(join(w.path, "new.txt"), "x\n"));
  });

  test("a head that is not the pushed commit is kept as it is", async () => {
    await refused(async (w) => {
      writeFileSync(join(w.path, "more.txt"), "x\n");
      await w.git("-C", w.path, "add", ".");
      await w.git("-C", w.path, "commit", "-q", "-m", "later");
    });
  });

  test("a remote that cannot be fetched keeps the worktree as it is", async () => {
    await refused(async (w) => void (await w.git("remote", "set-url", "origin", "/no/such")));
  });

  test("a card with a PASS for the landed commit is removed, branch and row too", async () => {
    const w = await heldWorld();
    w.verdict("PASS");
    const res = await done(w);
    expect(res.ok).toBe(true);
    expect(w.store.hasCardDone("C-1")).toBe(true);
    expect(existsSync(w.path)).toBe(false);
    expect(await w.git("branch", "--list", "devd/C-1")).toBe("");
    expect(w.store.worktreesOf("C-1", "hq")).toHaveLength(0);
  });
});
