import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const read = (f: string) => readFileSync(join(root, "roles", f), "utf8");
const FILES = ["em.md", "tl-reference.md", "release.md", "release-auto.md"];
const SENTENCE =
  "use bug when the card fixes behaviour that is wrong today, else feature, take the priority from the owner's standing decisions, and use urgent when work in progress is stopped by it;";

describe("role texts that file a card name the type and the priority", () => {
  for (const f of FILES) {
    test(`${f}: every filing command has both flags`, () => {
      const spans = [...read(f).matchAll(/`(devd (?:followup file|card create)[^`]*)`/g)];
      expect(spans.length).toBeGreaterThan(0);
      for (const m of spans) {
        expect(m[1]).toContain("--type");
        expect(m[1]).toContain("--priority");
      }
    });
  }

  for (const f of ["release.md", "release-auto.md"]) {
    test(`${f}: the release card is a high-priority feature`, () => {
      expect(read(f)).toContain(
        'devd card create "Release <version>" --body-file <file> --project <p> --type feature --priority high',
      );
    });
  }

  test("each filing rule holds the type and priority sentence", () => {
    const em = read("em.md")
      .split("\n")
      .find((l) => l.includes("`devd followup file <id>"));
    expect(em).toBeDefined();
    expect(em).toContain(SENTENCE);
    // The TL reference states the type and priority rule once, in the filing rules.
    const line = read("tl-reference.md")
      .split("\n")
      .find((l) => l.startsWith("- File a card with `--type <bug|feature>`"));
    expect(line).toBeDefined();
    expect(line).toContain("bug when the card fixes behaviour that is wrong today, else feature");
    expect(line).toContain("pick it from the owner's standing decisions");
    expect(line).toContain("urgent only when work in progress is stopped by it");
  });
});

describe("release templates prove the manifest diff with a command that holds after merge", () => {
  for (const f of ["release.md", "release-auto.md"]) {
    test(`${f}: names the two-commit diff and forbids the three-dot diff`, () => {
      const text = read(f);
      expect(text).toContain("`git diff --name-only <card-merge>^ <card-merge>`");
      expect(text).toContain("<card-merge> is the version card's landed merge commit");
      expect(text).toContain("or a three-dot diff against origin/main");
      expect(text).not.toContain("git diff --name-only HEAD~1 HEAD -- plugin/");
    });
  }
});
