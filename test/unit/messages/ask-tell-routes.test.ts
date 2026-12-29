import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

// Every place in src that stores an ask or a tell with a fixed recipient: the file, a text that
// starts the call, and the recipient that call names. Only the spec-cap ask changed: it goes
// to the EM and no longer to the owner (MOX-1531). Every other row keeps its former route.
type Site = { file: string; anchor: string; to: string };

const SITES: Site[] = [
  { file: "src/cli/review-spec.ts", anchor: "const asked = store.addDevdMessage({", to: '"em"' },
  { file: "src/cli/review-spec.ts", anchor: "const again = store.addDevdMessage({", to: '"em"' },
  { file: "src/tick/verify-reset.ts", anchor: 'type: "ask"', to: '"em"' },
  { file: "src/tick/em-digest.ts", anchor: "store.addDevdMessage({", to: '"em"' },
  { file: "src/machines/ensure.ts", anchor: "store.addDevdMessage({", to: '"em"' },
  { file: "src/poll/owner-reply.ts", anchor: 'kind: "owner-line"', to: '"em"' },
  { file: "src/cli/config.ts", anchor: "store.addDevdMessage({", to: '"owner"' },
  { file: "src/machines/health.ts", anchor: 'type: "message"', to: '"owner"' },
  { file: "src/poll/tick-stage.ts", anchor: "store.addDevdMessage({", to: '"owner"' },
];

describe("ask and tell creation sites keep their routes", () => {
  for (const site of SITES) {
    test(`${site.file} ${site.anchor} -> ${site.to}`, () => {
      const text = readFileSync(join(REPO_ROOT, site.file), "utf8");
      const at = text.indexOf(site.anchor);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(text.slice(at, at + 220)).toContain(`to: ${site.to}`);
    });
  }

  test("no spec-cap ask is addressed to the owner", () => {
    const text = readFileSync(join(REPO_ROOT, "src/cli/review-spec.ts"), "utf8");
    expect(text).not.toContain('to: "owner"');
  });
});
