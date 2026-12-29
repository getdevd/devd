import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sessionExitsFold } from "../../../src/core/folds/session-exits.ts";
import { stopSessionLocked } from "../../../src/sessions/lifecycle.ts";

const C1 = "a".repeat(40);

/** The shared world is loaded inside the test and asserted, so a base without it fails by assertion. */
async function worldOf() {
  const mod = await import("../../helpers/verify-landed-world.ts").catch(() => null);
  expect(mod?.world).toBeDefined();
  if (mod === null) throw new Error("no world");
  return mod.world();
}

describe("the verify-stop rule", () => {
  test("one file in src/tick writes the key prefix verify-stop:", () => {
    const dir = join(import.meta.dir, "../../../src/tick");
    const sites: string[] = [];
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
      const n = readFileSync(join(dir, f), "utf8").split("`verify-stop:").length - 1;
      for (let k = 0; k < n; k++) sites.push(f);
    }
    expect(sites).toEqual(["verify-landed.ts"]);
  });

  test("a stop of the rule records its name and reason in the exit event", async () => {
    const w = await worldOf();
    w.land(C1);
    const v = w.verifierAt(1);
    w.report(C1, "FAIL");
    await w.run();
    const exit = w.store.eventsOfKind("session.exit").find((e) => e.data.session === v);
    expect(exit?.data.reason).toBe("tick");
    expect(exit?.data.rule).toBe("verify-stop");
    expect(exit?.data.why).toContain("newer than the start of the verifier");
  });

  test("a resume clears the stale verdict: the session is not stopped again", async () => {
    const w = await worldOf();
    w.land(C1);
    const v = w.verifierAt(1);
    w.report(C1, "FAIL");
    await w.run();
    expect(w.live()).toEqual([]);
    w.clock.advance(1_000);
    expect(w.store.markSessionResumed(v)).toBe(true);
    w.runner.status_.set(v, "running");
    await w.run();
    await w.run();
    expect(w.live()).toEqual(["verifier"]);
  });

  test("a verdict that is new after the resume stops the session, with rule and reason", async () => {
    const w = await worldOf();
    w.land(C1);
    const v = w.verifierAt(1);
    w.report(C1, "FAIL");
    await w.run();
    const clock = w.clock;
    clock.advance(1_000);
    w.store.markSessionResumed(v);
    w.runner.status_.set(v, "running");
    clock.advance(1_000);
    w.report(C1, "FAIL");
    await w.run();
    expect(w.live()).toEqual([]);
    const exits = w.store.eventsOfKind("session.exit").filter((e) => e.data.session === v);
    expect(exits.at(-1)?.data.rule).toBe("verify-stop");
    expect(exits.at(-1)?.data.why).toContain("newer than the start of the verifier");
  });

  test("a stop with a rule names it; an old exit event with only reason tick still reads", async () => {
    const w = await worldOf();
    const id = w.engineer();
    await stopSessionLocked(id, w.ctx.life, "stop", "tick", "tick", { name: "r", why: "y" });
    const e = w.store.eventsOfKind("session.exit").at(-1);
    expect(e?.data).toMatchObject({ reason: "tick", rule: "r", why: "y" });
    w.store.appendEvent("session.exit", { session: "old", name: "n", reason: "tick" });
    const old = w.store.eventsOfKind("session.exit").at(-1);
    expect(old?.data).toEqual({ session: "old", name: "n", reason: "tick" });
    const state = sessionExitsFold.init();
    if (old === undefined) throw new Error("no event");
    expect(() => sessionExitsFold.step(state, old)).not.toThrow();
    expect(state.timeBySession.get("old")).toBe(old.at);
  });
});
