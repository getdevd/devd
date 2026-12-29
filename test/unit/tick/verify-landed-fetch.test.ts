import { describe, expect, test } from "bun:test";
import { C1, world } from "../../helpers/verify-landed-world.ts";

describe("verifyLanded: the repo is fetched before the environment is read", () => {
  test("a checkout behind origin is fetched first and the verifier starts", async () => {
    const fetched: string[] = [];
    const shown: { set?: () => void } = {};
    const w = world(null, undefined, undefined, undefined, {
      fetchOrigin: async (repo) => {
        fetched.push(repo);
        // Origin holds the commit once the fetch ran.
        shown.set?.();
      },
    });
    shown.set = () => {
      w.shown.body = C1;
    };
    w.engineer();
    w.land(C1);
    await w.run();
    expect(fetched).toHaveLength(1);
    expect(w.live()).toEqual(["verifier"]);
  });

  test("a failed fetch starts no verifier and names the hint", async () => {
    const w = world(C1, undefined, undefined, undefined, {
      fetchOrigin: async () => {
        throw new Error("git fetch origin failed in /r: could not resolve host");
      },
    });
    w.engineer();
    w.land(C1);
    await w.run();
    expect(w.spawned).toHaveLength(0);
    expect(w.live()).toEqual(["engineer"]);
    const errors = JSON.stringify(w.store.eventsOfKind("tick.error"));
    expect(errors).toContain("could not resolve host");
    expect(errors).toContain("run git fetch in the repo");
  });
});
