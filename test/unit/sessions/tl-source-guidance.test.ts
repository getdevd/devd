import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("the assembled TL role gives the reference doc that names devd source show", () => {
  const prompt = writeRolePrompt(join(tempDir(), "roles"), "tl");
  const reference = readFileSync(join(dirname(prompt), "tl-reference.md"), "utf8");
  expect(reference).toContain("devd source show <path> --project <p>");
  expect(readFileSync(prompt, "utf8")).toContain("roles/tl-reference.md");
});
