import { describe, expect, test } from "bun:test";
import { readCriteria } from "../../../src/core/card-criteria.ts";
import { cardTextRefusal } from "../../../src/gates/review/gate.ts";
import { unobservablePassFindings } from "../../../src/pmv/pmv.ts";

const card = (...lines: string[]) => `## Acceptance criteria\n\n${lines.join("\n")}\n`;
const read = (...lines: string[]) => {
  const got = readCriteria(card(...lines));
  if (!got.ok) throw new Error(got.error.problem);
  return got.value;
};

describe("the run field is one or more backticked commands", () => {
  test("separated by spaces, each one read", () => {
    const [c] = read("C1 | kind: unit | run: `bun test a` `bun test b` | assert: x");
    expect(c?.run).toEqual(["bun test a", "bun test b"]);
  });

  test.each([
    ["text outside the backticks", "run: do `ls` now"],
    ["text before the first command", "run: first `ls`"],
    ["a comma between commands", "run: `ls`, `pwd`"],
    ["an empty command", "run: `` `ls`"],
    ["a command of spaces", "run: ` `"],
    ["no command", "run: by hand"],
  ])("refuses %s", (_name, field) => {
    const got = readCriteria(card(`C1 | kind: unit | ${field} | assert: x`));
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error.field).toBe("run");
  });
});

describe("a review refuses a card whose criteria cannot be read", () => {
  test("an old numbered line gives the reason, not an empty list", () => {
    const text = card("C1 | kind: unit | assert: a", "2. [unit] b");
    expect(cardTextRefusal(text)).toContain("malformed criterion record, line 4");
  });

  test("records, an empty section and no section are not refused", () => {
    expect(cardTextRefusal(card("C1 | kind: unit | assert: a"))).toBeNull();
    expect(cardTextRefusal("## Acceptance criteria\n")).toBeNull();
    expect(cardTextRefusal("## Goal\n\ng\n")).toBeNull();
  });
});

describe("an assert that is only a judgement is not observable", () => {
  test("a vague assert with nothing to observe gets a finding that names its number", () => {
    const found = unobservablePassFindings(
      read("C1 | kind: unit | assert: a number", "C2 | kind: unit | assert: it feels smooth"),
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("criterion 2");
  });

  test("a number, quoted text or code makes the same wording observable", () => {
    const found = unobservablePassFindings(
      read(
        "C1 | kind: unit | assert: it feels smooth: the run takes under 2 s",
        'C2 | kind: unit | assert: the page looks like "Welcome"',
        "C3 | kind: unit | assert: the output is clean: `git status` prints nothing",
      ),
    );
    expect(found).toEqual([]);
  });
});
