import { describe, expect, test } from "bun:test";
import { layoutRoot } from "../../../src/sessions/worktree.ts";

describe("the clone of a worktree path, from the path alone", () => {
  test("a path of the layout <clone>/.devd/worktrees/<name> names its clone", () => {
    expect(layoutRoot("/a/b/.devd/worktrees/X")).toBe("/a/b");
  });

  test.each(["/a/b/worktrees/X", "/a/b", "/a/b/.devd/worktrees/X/sub", "/a/b/.git/worktrees/X"])(
    "%s is not of the layout",
    (path) => {
      expect(layoutRoot(path)).toBeNull();
    },
  );
});
