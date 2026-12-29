import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readCriteria } from "../../../src/core/card-criteria.ts";
import { capabilityNamesOf } from "../../../src/machines/capabilities.ts";
import { fitFindings } from "../../../src/pmv/pmv.ts";

const card = (tools: string) =>
  `## Acceptance criteria

C1 | kind: post-deploy | actor: verifier | host: hq | tools: ${tools} | output: ~/.devd/proofs/x.txt | assert: The table is read on the landed build.
`;

const records = (text: string) => {
  const read = readCriteria(text);
  if (!read.ok) throw new Error(read.error.problem);
  return read.value;
};

describe("spec review of capability names", () => {
  test("staging-signin and tool-sqlite3 pass, and both names are read", () => {
    const [c] = records(card("staging-signin, tool-sqlite3"));
    expect(c?.tools).toEqual(["staging-signin", "tool-sqlite3"]);
    expect(capabilityNamesOf(c?.tools ?? [])).toEqual(["staging-signin", "tool-sqlite3"]);
    expect(fitFindings(records(card("staging-signin, tool-sqlite3")))).toEqual([]);
  });

  test("a tool name with a character outside letters, digits and ._+- is refused when the card is read", () => {
    const read = readCriteria(card("staging-signin, tool-a$b"));
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.error.field).toBe("tools");
      expect(read.error.problem).toContain("tool-a$b");
    }
  });

  test("a misspelled capability is refused when the card is read", () => {
    const read = readCriteria(card("stagin-signin"));
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.error.problem).toContain("stagin-signin");
  });

  test("a dot inside or at the end of a tool name is kept", () => {
    expect(records(card("tool-python3.12, tool-foo."))[0]?.tools).toEqual([
      "tool-python3.12",
      "tool-foo.",
    ]);
    expect(fitFindings(records(card("tool-python3.12")))).toEqual([]);
  });

  test("the case of a program name is kept", () => {
    expect(capabilityNamesOf(records(card("tool-SQLite3"))[0]?.tools ?? [])).toEqual([
      "tool-SQLite3",
    ]);
  });

  test("a name of the phase table (browser) is valid", () => {
    expect(fitFindings(records(card("browser")))).toEqual([]);
  });
});

/** The `.ts` files under `dir`. */
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

describe("one resource gate", () => {
  test("the reopen names are gone and no job start reads the disk or load limit outside the gate", () => {
    const all = files("src").map((p) => ({ p, text: readFileSync(p, "utf8") }));
    expect(all.filter((f) => /AUTO_REOPEN_AFTER_MS|MAX_AUTO_REOPENS/.test(f.text))).toEqual([]);
    // The limit constants and the load comparison live in the gate and in the reading rule only.
    const readers = all
      .filter((f) => /diskThresholds\(/.test(f.text))
      .map((f) => f.p)
      .sort();
    expect(readers).toEqual(
      ["src/machines/disk.ts", "src/tick/disk-use.ts", "src/machines/cleanup.ts"].sort(),
    );
  });
});
