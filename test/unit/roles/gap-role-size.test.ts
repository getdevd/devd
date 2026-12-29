import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

const read = (f: string) => readFileSync(join(REPO_ROOT, f), "utf8");
/** The length of each role file before the card that added the owner need check. */
const BEFORE: Record<string, number> = {
  em: 21573,
  engineer: 30258,
  tl: 8998,
  verifier: 7807,
  "tl-reference": 25888,
};

test("no role file grows by more than 300 characters", () => {
  for (const [f, size] of Object.entries(BEFORE))
    expect(read(`roles/${f}.md`).length - size).toBeLessThanOrEqual(300);
});
