import { describe, expect, test } from "bun:test";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const NO_PAGE = { name: "local", base_url: "http://127.0.0.1:9" };

describe("verifyLanded: an environment that cannot say what it runs", () => {
  test.each([
    ["a pmv_environment without version_path", NO_PAGE, "has no version_path"],
    ["no pmv_environment", null, "no pmv_environment for"],
  ])("%s: no verifier, one wait, one blocker", async (_name, environment, why) => {
    const w = world(C1, environment);
    w.engineer();
    w.land(C1);
    await w.run();
    await w.run();
    expect(w.spawned).toHaveLength(0);
    const waits = w.store.cardEventsOfKind("A-1", "verify.waits");
    expect(waits).toHaveLength(1);
    expect(String(waits[0]?.data.why)).toContain(why);
    // The wait is the blocker of the TL: no message.
    expect(w.told).toHaveLength(0);
    const held = w.store.listBlockers();
    expect(held).toHaveLength(1);
    expect(held[0]?.owner).toBe("tl:p");
    expect(held[0]?.detail).toContain("A-1");
    expect(held[0]?.detail).toContain(C1.slice(0, 12));
  });

  test("a version page that names the landed commit starts the verifier, an older one waits", async () => {
    const w = world("f".repeat(40));
    w.engineer();
    w.land(C1);
    await w.run();
    expect(w.spawned).toHaveLength(0);
    expect(w.store.cardEventsOfKind("A-1", "verify.waits")).toHaveLength(1);
    expect(w.told).toHaveLength(0);
    w.shown.body = C1;
    await w.run();
    expect(w.spawned).toHaveLength(1);
  });

  test("a card with no post-deploy criterion starts with no environment, no wait, no tell", async () => {
    const w = world(C1, null);
    w.store.saveCardText({
      card_id: (await import("../../../src/core/ids.ts")).LinearId.parse("A-1"),
      connection: "c",
      title: "T",
      description:
        "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\nC2 | kind: post-merge | assert: Main.\n",
      saved_at: 2,
    });
    w.engineer();
    w.land(C1);
    await w.run();
    expect(w.spawned).toHaveLength(1);
    expect(w.store.cardEventsOfKind("A-1", "verify.waits")).toHaveLength(0);
    expect(w.told).toHaveLength(0);
  });

  test("an environment that declares no_version_page starts at once with no read", async () => {
    const w = world(C1, { ...NO_PAGE, no_version_page: true });
    let reads = 0;
    w.hooks.duringVersionRead = () => reads++;
    w.engineer();
    w.land(C1);
    await w.run();
    expect(w.spawned).toHaveLength(1);
    expect(reads).toBe(0);
    expect(w.store.cardEventsOfKind("A-1", "verify.waits")).toHaveLength(0);
  });
});
