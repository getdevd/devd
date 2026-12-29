import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

const read = (f: string) => readFileSync(join(REPO_ROOT, f), "utf8");
/** The length of each role file before the card that let the owner meet a need in chat. */
const BEFORE: Record<string, number> = { em: 21573, engineer: 30258 };

describe("owner need roles", () => {
  test("each role file grows by at most 300 characters", () => {
    for (const [role, before] of Object.entries(BEFORE))
      expect(read(`roles/${role}.md`).length).toBeLessThanOrEqual(before + 300);
  });

  test("the Engineer role names --check and the EM role names --owner-prompt", () => {
    expect(read("roles/engineer.md")).toContain("--check");
    expect(read("roles/em.md")).toContain("devd owner-need met <id> --owner-prompt");
  });

  test("the EM role never tells the owner to run a devd command", () => {
    expect(read("roles/em.md")).toContain("or tell the owner to run a devd command");
  });

  test("no message that src sends to the owner tells the owner to run a devd command", () => {
    const files = readdirSync(join(REPO_ROOT, "src"), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts"))
      .map((f) => `src/${f}`)
      .filter((f) => read(f).includes('to: "owner"'));
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const code = read(f);
      for (const m of code.matchAll(/to: "owner"/g)) {
        const near = code.slice(Math.max(0, m.index - 500), m.index + 500);
        // The message text next to the address: a string or a template, with escapes.
        for (const t of near.matchAll(/text:\s*(`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*")/g))
          expect(t[1], f).not.toMatch(/\\`devd [a-z]|\b(?:run|type) (?:\\`)?devd [a-z]/i);
      }
    }
  });
});
