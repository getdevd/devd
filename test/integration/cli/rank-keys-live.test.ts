import { describe, expect, test } from "bun:test";
import { cardNextRig } from "../../helpers/card-next-rig.ts";

describe("rank.keys in a running process", () => {
  test("two picks of one ready set differ when only rank.keys changes between them", async () => {
    const t = cardNextRig();
    expect(typeof t.devd).toBe("function");
    t.session("em1", "em");
    // Every card has a priority; none has a milestone, kind or blocker, so the default order is by priority.
    const first = await t.pick();
    expect(first[0]).toBe("A-3");
    const set = await t.devd(["config", "set", "rank.keys", "age"], {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "em1",
      DEVD_ROLE: "em",
    });
    expect(set.code).toBe(0);
    const second = await t.pick();
    expect(second[0]).not.toBe("A-3");
    expect([...second].sort()).toEqual([...first].sort());
  });
});
