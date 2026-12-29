/**
 * The real-tmux timing cases (a slow redraw, a box that never clears) were removed from the
 * integration tier. This test pins that the unit tier still asserts the same behaviour.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

const unit = (name: string): string =>
  readFileSync(join(REPO_ROOT, "test", "unit", "cli", name), "utf8");

// Each row: the removed case, the unit test file and test name, and the assertions it holds.
const COVER: ReadonlyArray<{ removed: string; file: string; test: string; asserts: string[] }> = [
  {
    removed: "a box that clears 1.5 s after Enter gets one Enter and the text once",
    file: "tell-pane.test.ts",
    test: "a slow redraw: the second read shows it left, one Enter",
    asserts: [
      "toEqual(TYPED)",
      "expect(enters(s)).toHaveLength(1)",
      "expect(unacked(s)).toBe(true)",
    ],
  },
  {
    removed: "a box that never clears gets two Enter presses and a submit failure",
    file: "tell-pane.test.ts",
    test: "six held reads: submit fails, unacked, not delivered",
    asserts: [
      'code: 1, out: "", err: submitFailed',
      "expect(enters(s)).toHaveLength(2)",
      "expect(unacked(s)).toBe(true)",
      "expect(s.delivered).toEqual([])",
    ],
  },
];

test.each(COVER)("$removed: a unit test asserts the same", ({ file, test: name, asserts }) => {
  const source = unit(file);
  const start = source.indexOf(`test("${name}"`);
  expect(start).toBeGreaterThanOrEqual(0);
  const body = source.slice(start, source.indexOf("\n  });", start));
  for (const a of asserts) expect(body).toContain(a);
});
