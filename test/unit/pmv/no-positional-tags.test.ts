/**
 * No check reads a criterion's kind from a tag at the start of its text: the kind is a field of
 * the stored record.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

describe("no tag check reads a tag by position", () => {
  const TAGS = "(?:unit|local-stack|e2e|post-deploy|pre-merge|post-merge)";
  const POSITIONAL = [
    new RegExp(`startsWith\\(\\s*"\\[${TAGS}\\]"`),
    new RegExp(`\\[\\s*"\\[${TAGS}\\]"\\s*,`),
    // A regex literal anchored at the start whose first bracket names a tag: /^\\?\[(e2e|...
    new RegExp(`/\\^[^/\\n]*\\\\\\[\\(?(?:\\?:)?${TAGS}`),
  ];
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
    });

  test("src has none", () => {
    const hits = files(join(REPO_ROOT, "src")).flatMap((path) =>
      readFileSync(path, "utf8")
        .split("\n")
        .flatMap((line, i) =>
          POSITIONAL.some((re) => re.test(line)) ? [`${path}:${i + 1}: ${line.trim()}`] : [],
        ),
    );
    expect(hits).toEqual([]);
  });

  test("the check catches the old forms", () => {
    for (const line of [
      'if (criterionText.startsWith("[post-deploy]")) return "post-deploy";',
      'const UNIT_TAGS = ["[unit]", "[local-stack]"];',
      "const ENVIRONMENT_TAG = /^\\\\?\\[(e2e|post-deploy)\\\\?\\]/i;",
    ])
      expect(POSITIONAL.some((re) => re.test(line))).toBe(true);
  });
});
