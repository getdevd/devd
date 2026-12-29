import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ROOT = join(import.meta.dir, "../../..");
const read = (f: string) => readFileSync(join(ROOT, f), "utf8").replace(/\s+/g, " ");

test("the planner role names the section, the list and the standing-decision lookup", () => {
  const dir = tempDir();
  const embedded = readFileSync(writeRolePrompt(dir, "planner"), "utf8").replace(/\s+/g, " ");
  for (const text of [read("roles/planner.md"), embedded]) {
    for (const term of [
      "## Open decisions",
      "spend",
      "credential",
      "sudo",
      "new host",
      "scope widening",
      "standing decision",
    ])
      expect(text).toContain(term);
  }
});

test("the TL role says a tl or em line does not block Ready", () => {
  const dir = tempDir();
  writeRolePrompt(dir, "tl");
  const copy = readFileSync(join(dir, "tl-reference.md"), "utf8").replace(/\s+/g, " ");
  for (const text of [read("roles/tl-reference.md"), copy])
    expect(text).toContain(
      "a `who: tl` or `who: em` line leaves Ready open and the Engineer asks as before",
    );
});
