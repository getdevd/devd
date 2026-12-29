/** A card key is also a git branch name: the worktree of a new card is checked out on it. */
import { expect, test } from "bun:test";
import { cardKey } from "../../../src/core/ids.ts";
import { runSync } from "../../../src/core/run.ts";

test("a card key is a valid git branch name", () => {
  const key = cardKey("lower-workspace", "AGX-4");
  // hygiene-allow real-deadline: a kill limit for a child that ends at once.
  const checked = runSync(["git", "check-ref-format", "--branch", key], { timeoutMs: 10_000 });
  expect(checked.exitCode).toBe(0);
});
