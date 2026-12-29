import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { draftRecords } from "../../../src/core/card-criteria.ts";
import {
  PHASE_TABLE,
  PHASES,
  type PhaseEntry,
  type PhaseTable,
  uncoveredPhases,
} from "../../../src/pmv/phase-table.ts";
import { fitFindings } from "../../../src/pmv/pmv.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";

const card = (...records: string[]) =>
  `## Acceptance criteria\n${records.map((c, i) => `C${i + 1} | ${c}`).join("\n")}\n`;
const find = (text: string, table?: PhaseTable) => fitFindings(draftRecords(text), table);

const entry = (over: Partial<PhaseEntry>): PhaseEntry => ({
  network: false,
  secrets: false,
  write: false,
  installed: false,
  hosts: ["*"],
  minutes: 9,
  ...over,
});
const FAKE: PhaseTable = {
  unit: entry({}),
  "pre-merge": entry({ write: true, network: true, secrets: true, minutes: 60 }),
  "post-merge": entry({ hosts: ["hq"] }),
  "post-deploy": entry({ write: true, network: true, secrets: true, minutes: 120 }),
  e2e: entry({ network: true, minutes: 120 }),
};

describe("fit check", () => {
  test("a post-merge criterion with a staging write host names the missing capability", () => {
    const found = find(
      card("kind: post-merge | host: staging-write | assert: Check the post; it shows"),
      FAKE,
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("[high] FAIL: criterion 1");
    expect(found[0]).toContain("write");
    expect(found[0]).toContain("phases that have them: pre-merge, post-deploy");
  });

  test("the word staging in the assert text alone gives no finding", () => {
    const text = card(
      "kind: post-merge | host: hq | assert: Make a post on staging and read it back.",
    );
    expect(find(text, FAKE)).toEqual([]);
    expect(find(text)).toEqual([]);
  });

  test("three fitting criteria give no finding", () => {
    const text = card(
      "kind: unit | assert: The parser rejects an empty file.",
      "kind: post-merge | host: hq | assert: Read the file.",
      "kind: post-deploy | actor: verifier | host: hq | tools: network | output: ~/o.txt | assert: Read the page.",
    );
    expect(find(text)).toEqual([]);
  });

  test("a full suite in post-merge is over the 9-minute limit", () => {
    const found = find(card("kind: post-merge | tools: full-suite | assert: The suite passes."));
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("10 minutes of run time");
    expect(found[0]).toContain("pre-merge");
  });

  test("a write need fails in post-deploy and e2e and a live-post in unit, not in pre-merge", () => {
    for (const kind of ["post-deploy", "e2e"]) {
      const found = find(
        card(
          `kind: ${kind} | actor: verifier | host: hq | tools: staging-write | output: ~/o.txt | assert: Make a post.`,
        ),
      );
      expect(found).toHaveLength(1);
      expect(found[0]).toContain("write");
    }
    expect(find(card("kind: pre-merge | tools: live-post | assert: Send a post."))).toHaveLength(0);
    expect(find(card("kind: unit | tools: live-post | assert: Send a post."))).toHaveLength(1);
  });

  test("a release-dependent pre-merge criterion fails through the table", () => {
    const found = find(
      card("kind: pre-merge | tools: installed-release | assert: Check the install."),
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("installed");
    expect(found[0]).toContain("post-deploy");
  });
});

describe("phase table", () => {
  test("every phase has an entry", () => {
    expect(uncoveredPhases(PHASE_TABLE)).toEqual([]);
    const fake: PhaseTable = { ...PHASE_TABLE };
    delete fake["post-deploy"];
    expect(uncoveredPhases(fake)).toEqual(["post-deploy"]);
    expect(PHASES).toHaveLength(5);
  });

  test("the source holds none of the removed word-list checks", () => {
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
      });
    const names = ["SLOW_MEANS", "phaseConflictFindings", "classedActionFindings"];
    const hits = files(join(REPO_ROOT, "src")).filter((f) => {
      const text = readFileSync(f, "utf8");
      return names.some((n) => text.includes(n));
    });
    expect(hits).toEqual([]);
  });
});
