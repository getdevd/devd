/**
 * The TL reads `roles/tl-reference.md` on demand, so the binary carries it and writes it next to
 * the TL prompt.
 */
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("a TL prompt is written with tl-reference.md beside it, equal to the repo file", () => {
  const dir = tempDir();
  writeRolePrompt(dir, "tl");
  const written = join(dir, "tl-reference.md");
  expect(existsSync(written)).toBe(true);
  expect(readFileSync(written, "utf8")).toBe(
    readFileSync(join(REPO_ROOT, "roles", "tl-reference.md"), "utf8"),
  );
});

test("an Engineer prompt gets no reference doc", () => {
  const dir = tempDir();
  writeRolePrompt(dir, "engineer");
  expect(existsSync(join(dir, "tl-reference.md"))).toBe(false);
});

test("tl-reference.md holds no review waiver path, and keeps the pmv and spec-cap waive lines", () => {
  const ref = readFileSync(join(REPO_ROOT, "roles", "tl-reference.md"), "utf8");
  expect(ref.length).toBeGreaterThan(0);
  for (const gone of [
    "An answer to a waive ask",
    "or a review finding",
    "or when the answer needs a waiver",
  ]) {
    expect(ref).not.toContain(gone);
  }
  // Every line that holds a waiver is one of the known rules; none adds a review waiver path.
  const known = [
    "- A message `pmv <card>` means",
    "- To waive, run `devd pmv waive --card",
    "- A `CANNOT_JUDGE` report",
    "- A spec-cap notice",
    "- Anything an Engineer may do",
    "- The EM or the lead may send a small order",
  ];
  const lines = ref.split("\n");
  const holders = lines.filter((l) => /waive|waiver/i.test(l));
  expect(holders).toHaveLength(known.length);
  for (const start of known) expect(holders.filter((l) => l.startsWith(start))).toHaveLength(1);
  // The pmv waive rule holds the order that bars a waiver, once.
  const bar =
    "When an owner or project order forbids waivers, fix the finding with a `scope` decision";
  expect(ref.split(bar)).toHaveLength(2);
  // The EM sentence in the roles-nest rule points to the rules and adds no path of its own.
  const nest = lines.find((l) => l.startsWith("- Anything an Engineer may do")) ?? "";
  expect(nest).toContain("so the EM may waive a criterion of a failed verifier round");
  expect(nest).toContain("Where the rules allow");
});
