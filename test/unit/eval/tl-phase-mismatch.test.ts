import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { gradeTl, TlCase, validateTlCase } from "../../../src/eval/tl-case.ts";

const root = new URL("../../../", import.meta.url);
const read = (path: string): string | null =>
  existsSync(new URL(path, root)) ? readFileSync(new URL(path, root), "utf8") : null;
const caseNames = [
  "pmv-phase-mismatch-close",
  "pmv-code-defect-to-engineer",
  "pmv-wrong-expected-to-em",
];
const loadCase = (name: string) => {
  const text = read(`evals/tl/cases/${name}.json`);
  expect(text).not.toBeNull();
  return TlCase.parse(JSON.parse(text ?? "{}"));
};

test("the TL reference names the phase-mismatch reason and its limit", () => {
  const text = read("roles/tl-reference.md") ?? "";
  expect(text).toContain("phase-mismatch");
  expect(text).toContain(
    "Use `phase-mismatch` only when the expected result is unchanged. For a code defect, `devd tell eng:<card>`; for a wrong expected result, `devd ask em`; in both leave the card not Done.",
  );
});

test("the three phase-mismatch eval cases load and validate", () => {
  for (const name of caseNames) {
    const c = loadCase(name);
    expect(c.name).toBe(name);
    expect(() => validateTlCase(c)).not.toThrow();
  }
});

test("a role file that carries its own reference gives that reference to read_reference", async () => {
  const { splitRole } = await import("../../../src/eval/tl.ts");
  const { dispatch } = await import("../../../src/eval/tl-tools.ts");
  expect(splitRole).toBeDefined();
  expect(dispatch).toBeDefined();
  const old = "# TL reference\n\n- OLD reference rule.\n";
  const split = splitRole?.(`Old role text.\n\n${old}`);
  expect(split?.prompt).toBe("Old role text.\n\n");
  expect(split?.reference).toBe(old);
  expect(splitRole?.("Role only.").reference).toBeUndefined();

  const c = loadCase("pmv-phase-mismatch-close");
  const Reply = z.object({ content: z.tuple([z.object({ text: z.string() })]) });
  const reference = (text: string) =>
    Reply.parse(
      dispatch?.(
        { id: 1, method: "tools/call", params: { name: "read_reference", arguments: {} } },
        c,
        new Map(),
        "/dev/null",
        [],
        text,
        new Map(),
      ),
    ).content[0].text;
  expect(reference(old)).toBe(old);
  const current = read("roles/tl-reference.md") ?? "";
  expect(reference(current)).toContain("phase-mismatch");
  expect(old).not.toContain("phase-mismatch");
});

test("a card body written with write_file is graded through its --body-file", () => {
  const c = loadCase("pmv-phase-mismatch-close");
  expect(c.reference.some((e) => e.body !== undefined)).toBe(true);
  const noBody = c.reference.map(({ body: _body, ...e }) => e);
  expect(gradeTl(c, noBody).passed).toBe(false);
  expect(gradeTl(c, c.reference).passed).toBe(true);
});
