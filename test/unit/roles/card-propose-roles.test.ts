import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const read = (f: string) => readFileSync(join(ROOT, f), "utf8").replace(/\s+/g, " ");

test("the TL role names devd card accept and bars a criterion change in chat alone", () => {
  const text = read("roles/tl-reference.md");
  expect(text).toContain("`devd card accept <proposal>`");
  expect(text).toContain("`devd card propose`");
  expect(text).toContain("`devd card accept <proposal>` for an Engineer's `devd card propose`");
});

test("the Engineer role proposes with devd card propose and stucks only on a human decision", () => {
  const text = read("roles/engineer.md");
  expect(text).toContain("`devd card propose <card> --body-file <file>");
  expect(text).toContain("Run `devd stuck` when a human must decide");
});
