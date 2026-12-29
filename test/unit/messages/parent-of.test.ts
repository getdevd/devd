import { describe, expect, test } from "bun:test";
import * as address from "../../../src/messages/address.ts";

describe("parentOf", () => {
  const TABLE: [string, { role: string; project: string | null } | null, string | null][] = [
    ["engineer", { role: "engineer", project: "devd" }, "tl:devd"],
    ["groomer", { role: "groomer", project: "devd" }, "tl:devd"],
    ["tl", { role: "tl", project: "devd" }, "em"],
    ["em", { role: "em", project: null }, "lead"],
    ["no session", null, null],
  ];
  test.each(TABLE)("%s", (_name, row, want) => {
    // A base without the change has no such export: fail by assertion, not at load.
    expect(address.parentOf).toBeDefined();
    expect(address.parentOf(row)).toBe(want);
  });
});
