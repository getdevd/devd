import { describe, expect, test } from "bun:test";
import { cardNextRig } from "../../helpers/card-next-rig.ts";

describe("the pin list across a store restart", () => {
  test("two pinned cards come back in order from the database file", async () => {
    const t = cardNextRig();
    t.session("tl1", "tl");
    const res = await t.cli(["next", "A-1", "A-2", "--project", "p"], {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "tl1",
    });
    expect(res.code).toBe(0);
    // Each helper call opens the database file anew and closes it.
    expect(t.pins()).toEqual(["A-1", "A-2"]);
    expect((await t.pick()).slice(0, 2)).toEqual(["A-1", "A-2"]);
  });

  test("an engineer, an absent role and an unrecognized role exit 1 and change nothing", async () => {
    const t = cardNextRig();
    t.session("tl1", "tl");
    t.session("eng1", "engineer");
    t.session("g1", "groomer");
    t.sessionWithOddRole("odd1", "wizard");
    t.sessionWithOddRole("odd2", "");
    await t.cli(["next", "A-1", "--project", "p"], {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "tl1",
    });
    // The schema allows no null role, so an absent role is a call with no session id. An
    // unrecognized role is a stored role devd does not know, or a session it does not know.
    for (const env of [
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "eng1" },
      {},
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "" },
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "g1" },
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "odd1" },
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "odd2" },
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "nobody" },
    ]) {
      expect((await t.cli(["next", "A-2", "--project", "p"], env)).code).toBe(1);
      expect((await t.cli(["next", "--clear", "--project", "p"], env)).code).toBe(1);
      expect(t.pins()).toEqual(["A-1"]);
    }
  });
});
