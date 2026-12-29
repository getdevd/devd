import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const text = (): string => readFileSync(new URL("../../../roles/em.md", import.meta.url), "utf8");

test("the EM role syncs the HQ checkout to the remote default branch before it reads code", () => {
  const t = text();
  expect(t).toContain("Before you read a project repo's code on HQ, sync its HQ checkout");
  expect(t).toContain("fetch origin");
  expect(t).toContain("`origin/main`, or `origin/master` when the remote has no main");
  expect(t).toContain("merge --ff-only origin/<branch>");
});

test("the EM role leaves a dirty or ahead checkout alone and reports it", () => {
  const t = text();
  expect(t).toContain("uncommitted changes or local commits that are not on the remote");
  expect(t).toContain("was not synced");
});
