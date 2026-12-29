/** A verifier checkout goes when its landing is settled, not when its session ends. */
import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryLogger } from "../../../src/core/log.ts";
import { makeVerifierCheckouts, recordCheckout } from "../../../src/sessions/verifier-checkout.ts";
import { gitIn, gitRunnerIn } from "../../helpers/git-in.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { C1, C2, world } from "../../helpers/verify-landed-world.ts";

/** A landed card with one verifier checkout in each of `count` clones. */
async function rig(count = 1) {
  const w = world();
  w.land(C1);
  const clones: { clone: string; commit: string }[] = [];
  for (let i = 0; i < count; i++) {
    const clone = tempDir();
    await gitIn(clone, "init", "-q", "-b", "main");
    writeFileSync(join(clone, "a"), String(i));
    await gitIn(clone, "add", ".");
    await gitIn(clone, "commit", "-q", "-m", "one");
    clones.push({ clone, commit: await gitIn(clone, "rev-parse", "HEAD") });
  }
  const made = await makeVerifierCheckouts("A-1", "1", clones, {
    clock: w.clock,
    logger: new MemoryLogger(w.clock),
  });
  if (!made.ok) throw new Error(made.error);
  for (const checkout of made.value)
    recordCheckout(
      w.store,
      "A-1",
      "hq",
      { suffix: "1", landed: clones.map((c) => ({ repo_key: c.clone, commit: c.commit })) },
      checkout,
    );
  Object.assign(w.ctx.life, { git: gitRunnerIn });
  return { w, clone: clones[0]?.clone ?? "", paths: made.value.map((m) => m.path) };
}

const listed = (clone: string) => gitIn(clone, "worktree", "list");

describe("settling a verifier checkout", () => {
  test("it stays after the session ends and goes once the verdict is stored", async () => {
    const { w, clone, paths } = await rig();
    const path = paths[0] ?? "";
    await w.run();
    expect(existsSync(path)).toBe(true);
    w.report(C1, "PASS");
    await w.run();
    expect(existsSync(path)).toBe(false);
    expect(await listed(clone)).not.toContain(".devd/verifier");
  });

  test("a newer landing of the card removes the older checkout", async () => {
    const { w, clone, paths } = await rig();
    const path = paths[0] ?? "";
    w.land(C2);
    await w.run();
    expect(existsSync(path)).toBe(false);
    expect(await listed(clone)).not.toContain(".devd/verifier");
  });

  test("a running verifier keeps its checkout, whatever the verdict", async () => {
    const { w, paths } = await rig();
    const path = paths[0] ?? "";
    w.report(C1, "PASS");
    w.verifierAt(1);
    await w.run();
    expect(existsSync(path)).toBe(true);
  });

  test("a verifier of a newer landing does not hold the older landing's checkout", async () => {
    const { w, paths } = await rig();
    w.land(C2);
    w.verifierAt(1);
    w.store.appendEvent("verify.started", { card: "A-1", commit: C2, seq: 2, round: 1 });
    await w.run();
    expect(existsSync(paths[0] ?? "")).toBe(false);
  });

  test("a newer landing removes the checkout of an older landing's running verifier", async () => {
    const { w, paths } = await rig();
    w.verifierAt(1);
    w.store.appendEvent("verify.started", { card: "A-1", commit: C1, seq: 1, round: 1 });
    w.land(C2);
    await w.run();
    expect(existsSync(paths[0] ?? "")).toBe(false);
  });

  test("a verifier that just reported frees its checkout in the same pass", async () => {
    const { w, paths } = await rig();
    w.verifierAt(1);
    w.store.appendEvent("verify.started", { card: "A-1", commit: C1, seq: 1, round: 1 });
    w.report(C1, "FAIL");
    await w.run();
    expect(w.live()).toEqual([]);
    expect(existsSync(paths[0] ?? "")).toBe(false);
  });

  test("a landing of two repos has both checkouts removed with its verdict", async () => {
    const { w, clone, paths } = await rig(2);
    expect(paths).toHaveLength(2);
    await w.run();
    for (const p of paths) expect(existsSync(p)).toBe(true);
    w.report(C1, "PASS");
    await w.run();
    for (const p of paths) expect(existsSync(p)).toBe(false);
    expect(await listed(clone)).not.toContain(".devd/verifier");
  });
});
