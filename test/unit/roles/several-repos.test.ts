import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8").replace(/\s+/g, " ");

test("the Engineer role states the rules of a card of several repositories", () => {
  const text = read("roles/engineer.md");
  expect(text).toContain("A card of several repositories has one worktree per repo");
  expect(text).toContain("`DEVD_WORKTREES` lists them");
  expect(text).toContain("Run each verify stage in every worktree");
  expect(text).toContain("Run the review once and the ship once");
});

test("the TL reference states how a card names several repositories", () => {
  const text = read("roles/tl-reference.md");
  expect(text).toContain("on its own line `Repo: <name>` in the card text");
  expect(text).toContain("one Engineer with one worktree per repo, so add no `--repo`");
  expect(text).toContain("Never split one goal into a card per repo");
});
