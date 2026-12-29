import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const role = () =>
  readFileSync(join(import.meta.dir, "../../../roles/engineer.md"), "utf8").replace(/\s+/g, " ");

test("verify wait: the Engineer waits on its own verify command, and names the five condition forms", () => {
  const text = role();
  expect(text).toContain("--until command:verify");
  for (const form of [
    "command:<name>",
    "dependency:<card>",
    "deploy:<env>@<commit>",
    "reply:<ask id>",
    "need:<need id>",
  ])
    expect(text).toContain(form);
  expect(text).not.toContain("verify-ended");
});
