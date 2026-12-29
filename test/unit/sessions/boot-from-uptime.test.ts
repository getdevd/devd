import { describe, expect, test } from "bun:test";
import { bootFromUptime } from "../../../src/sessions/lifecycle.ts";

describe("bootFromUptime", () => {
  test("subtracts the uptime from now", () => {
    expect(bootFromUptime("100.5 400.2\n", 200_000)).toBe(99_500);
  });
  test("a text with no number gives null", () => {
    expect(bootFromUptime("", 1)).toBeNull();
  });
});
