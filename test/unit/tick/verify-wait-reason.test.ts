import { describe, expect, test } from "bun:test";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const INSTALLED = { name: "devd", installed: true };

/** A world with an installed devd whose deploy read answers `answer`. */
function installedWorld(answer: "no" | "unknown") {
  const w = world(C1, INSTALLED, undefined, undefined, {
    inTag: async (_repo, _version, commits) => {
      if (answer === "unknown") throw new Error("git merge-base: lookup failed");
      return commits.filter((c) => c !== C1);
    },
  });
  w.engineer();
  w.land(C1);
  return w;
}

describe("verify.waits: the reason of the wait", () => {
  test.each<["no" | "unknown", string]>([
    ["no", "not-in-tag"],
    ["unknown", "unknown"],
  ])("a deploy read of %s stores reason %s, once per commit", async (answer, reason) => {
    const w = installedWorld(answer);
    await w.run();
    await w.run();
    const waits = w.store.eventsOfKind("verify.waits");
    expect(waits).toHaveLength(1);
    expect(waits[0]?.data.reason).toBe(reason);
  });

  test("the config gap of the project stores reason config", async () => {
    const w = world(C1, null);
    w.engineer();
    w.land(C1);
    await w.run();
    await w.run();
    const waits = w.store.eventsOfKind("verify.waits");
    expect(waits).toHaveLength(1);
    expect(waits[0]?.data.reason).toBe("config");
  });
});
