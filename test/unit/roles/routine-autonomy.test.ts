/** The role texts let the Engineer and the TL settle routine questions, and keep the gates where they are. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

function role(file: string): string {
  return readFileSync(join(REPO_ROOT, "roles", file), "utf8");
}

const SAME = "The meaning of the criterion does not change.";

test("autonomy.md has three engineer items for spec errors", () => {
  const lines = role("autonomy.md").split("\n");
  expect(lines).toContain(
    `11. [engineer] Change a test file path that \`lint/test-tiers.ts\` rejects to the nearest path it accepts. ${SAME}`,
  );
  expect(lines).toContain(
    `12. [engineer] Change a criterion's file name to the file the card's "Where the code is" names, when the named file does not exist and that section names exactly one file that fits. With two or more candidates, ask the parent. ${SAME}`,
  );
  expect(lines).toContain(
    `13. [engineer] Rewrite a numbered-list form that the criteria parser rejects into one it accepts. ${SAME}`,
  );
});

test("autonomy.md has the Decided alone record and the limits", () => {
  const text = role("autonomy.md");
  expect(text).toContain(
    'The Engineer records each such change in its closeout comment under the heading "Decided alone", one line per change.',
  );
  expect(text).toContain(
    "A change that alters what a criterion checks, a gate skip and a waiver are never covered by items 11 to 13: they go to the parent.",
  );
  expect(text).toContain(
    "Items 11 to 13 never cover a change that alters what a criterion checks, a gate skip or a waiver.",
  );
});

test("engineer.md reads decisions.md before it reports no order known", () => {
  expect(role("engineer.md")).toContain(
    "read `decisions.md` in the devd home directory when the order is not in them, before you report that no order is known.",
  );
});

test("tl-reference.md answers a review dispute ask", () => {
  expect(role("tl-reference.md")).toContain(
    "For a review dispute ask from an Engineer, run `devd review raise-cap <card>` when the card is at its current review cap and below the hard cap, then tell the Engineer to fix the finding or dispute it again with a reason; when the card is below its current cap, tell the Engineer to continue; at the hard cap with the finding unresolved, ask the EM.",
  );
});

test("em.md and tl-reference.md bound a direct small order", () => {
  expect(role("em.md")).toContain(
    "You or the lead may send a small order straight to `tl:<project>` when it is card-local, costs no money and touches no gate, waiver, release or scope change; the TL runs it and records it with `devd card comment`; an order outside that bound goes through the EM as today.",
  );
  expect(role("tl-reference.md")).toContain(
    "The EM or the lead may send a small order straight to `tl:<project>` when it is card-local, costs no money and touches no gate, waiver, release or scope change; run it and record it with `devd card comment`. Route an order outside that bound through the EM.",
  );
});
