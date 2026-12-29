/** `notStartedReason` names the first matching reason, in a fixed order. */
import { describe, expect, test } from "bun:test";
import type { NotStartedInput } from "../../../src/tick/finish.ts";

const clear: NotStartedInput = {
  hasEngineer: false,
  specPassed: true,
  room: 1,
  blocked: false,
  held: false,
};
const load = async () => {
  const mod = await import("../../../src/tick/finish.ts");
  expect(mod.notStartedReason).toBeDefined();
  return (o: Partial<NotStartedInput>) => mod.notStartedReason({ ...clear, ...o });
};

describe("notStartedReason", () => {
  test("each single condition returns its own reason", async () => {
    const of = await load();
    expect(of({ hasEngineer: true })).toBe("engineer");
    expect(of({ held: true })).toBe("held");
    expect(of({ blocked: true })).toBe("dependency");
    expect(of({ specPassed: false })).toBe("review");
    expect(of({ room: 0 })).toBe("slots");
    expect(of({})).toBeUndefined();
  });

  test("the earlier reason wins in each adjacent pair", async () => {
    const of = await load();
    expect(of({ hasEngineer: true, held: true })).toBe("engineer");
    expect(of({ held: true, blocked: true })).toBe("held");
    expect(of({ blocked: true, specPassed: false })).toBe("dependency");
    expect(of({ specPassed: false, room: 0 })).toBe("review");
  });
});
