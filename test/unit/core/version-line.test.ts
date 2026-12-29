import { expect, test } from "bun:test";
import { VERSION, versionLine, versionOfOutput } from "../../../src/core/version.ts";

test("line 1 is the version and line 2 is `built: YYYY-MM-DD`", () => {
  const [one, two, ...rest] = versionLine().split("\n");
  expect(one).toBe(VERSION);
  expect(two).toMatch(/^built: \d{4}-\d{2}-\d{2}$/);
  expect(rest).toEqual([]);
});

test("line 2 is the first ten characters of the embedded build time", () => {
  expect(versionLine("1.2.3", "2001-02-03T04:05:06Z")).toBe("1.2.3\nbuilt: 2001-02-03");
});

test("a caller reads the version out of a new or an older build's output", () => {
  expect(versionOfOutput("1.2.3\nbuilt: 2026-01-02\n")).toBe("1.2.3");
  expect(versionOfOutput("1.2.3 (built 2026-01-02T03:04:05Z)\n")).toBe("1.2.3");
  expect(versionOfOutput("1.2.3\n")).toBe("1.2.3");
  expect(versionOfOutput("")).toBe("");
});
