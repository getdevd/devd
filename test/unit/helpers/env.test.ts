import { describe, expect, test } from "bun:test";
import { dirname } from "node:path";
import { childEnv, tool, withPath } from "../../helpers/env.ts";

describe("the controlled child environment", () => {
  test("fixes git config, the object format, locale and colour; HOME is the one given", () => {
    expect(childEnv("/h")).toMatchObject({
      HOME: "/h",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_DEFAULT_HASH: "sha1",
      LANG: "C",
      LC_ALL: "C",
      NO_COLOR: "1",
    });
    // Not the user's config: the repo's own file, which only turns off git's background work.
    expect(childEnv("/h").GIT_CONFIG_GLOBAL).toMatch(/\/test\/helpers\/gitconfig$/);
  });

  test("PATH holds only the resolved tools' directories, git's among them, and Bun's", () => {
    const dirs = (childEnv("/h").PATH ?? "").split(":");
    expect(dirs).toContain(dirname(tool("git")));
    expect(dirs).toContain(dirname(process.execPath));
    expect(new Set(dirs).size).toBe(dirs.length);
    expect(withPath("/stubs").split(":")[0]).toBe("/stubs");
  });

  test("TMPDIR and DEVD_TEST_RUN always reach the child; the caller's extras come last", () => {
    const saved = { TMPDIR: process.env.TMPDIR, DEVD_TEST_RUN: process.env.DEVD_TEST_RUN };
    process.env.TMPDIR = "/run-root";
    process.env.DEVD_TEST_RUN = "marker-1";
    try {
      expect(childEnv("/h", { HOME: "/other", X: "1" })).toMatchObject({
        TMPDIR: "/run-root",
        DEVD_TEST_RUN: "marker-1",
        HOME: "/other",
        X: "1",
      });
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("Bun's download cache is the machine's, not the child's HOME", () => {
    const cache = childEnv("/h").BUN_INSTALL_CACHE_DIR ?? "";
    expect(cache).not.toBe("");
    expect(cache.startsWith("/h/")).toBe(false);
  });

  test("a tool that is not installed is an error naming it", () => {
    expect(() => tool("devd-no-such-tool")).toThrow("devd-no-such-tool is not installed");
  });
});
