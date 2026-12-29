import { describe, expect, test } from "bun:test";
import { childEnv } from "../../helpers/env.ts";

describe("the clean-up tmp root of a child", () => {
  test("is a folder under the given home, so the script never reads the machine's tmp folder", () => {
    const root = childEnv("/home-x/test-home").DEVD_CLEANUP_TMPROOT ?? "";
    expect(root.startsWith("/home-x/test-home/")).toBe(true);
  });

  test("a value in the second argument replaces it", () => {
    expect(childEnv("/h", { DEVD_CLEANUP_TMPROOT: "/own" }).DEVD_CLEANUP_TMPROOT).toBe("/own");
  });
});
