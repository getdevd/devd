import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CriteriaError,
  type CriterionRecord,
  describeCriteriaError,
  readCriteria,
} from "../../../src/core/card-criteria.ts";
import type { Store } from "../../../src/core/store.ts";
import {
  hasPostDeploy,
  postDeployCriteria,
  storedVerifierCriteria,
  verifierCriteria,
} from "../../../src/pmv/report.ts";

const card = (...lines: string[]) => `## Acceptance criteria\n\n${lines.join("\n")}\n`;
const fixture = (name: string) =>
  readFileSync(join(import.meta.dir, "../../fixtures/criteria", name), "utf8");

const records = (text: string): readonly CriterionRecord[] => {
  const read = readCriteria(text);
  if (!read.ok) throw new Error(JSON.stringify(read.error));
  return read.value;
};
const errorOf = (text: string): CriteriaError => {
  const read = readCriteria(text);
  if (read.ok) throw new Error(`read ${read.value.length} records`);
  return read.error;
};

const LIVE = "actor: verifier | host: hq | output: ~/.devd/proofs/x/a.txt";

describe("readCriteria accepts", () => {
  test("one record of each kind with every optional field set", () => {
    const text = card(
      "C1 | kind: unit | actor: tick | host: local | repo: api | tools: browser, tool-sqlite3 | run: `bun test a` `bun test b` | output: /var/proofs/o.txt | assert: a",
      "C2 | kind: pre-merge | repo: web | assert: b",
      "- C3 | kind: post-merge | host: hq | tools: staging-signin | assert: c",
      `C4 | kind: post-deploy | ${LIVE} | assert: d`,
      "C5 | kind: e2e | actor: person | host: w1 | repo: r | tools: network | run: `x | y` | output: /var/proofs/e2e.txt | assert: e",
    );
    const got = records(text);
    expect(got.map((r) => r.kind)).toEqual([
      "unit",
      "pre-merge",
      "post-merge",
      "post-deploy",
      "e2e",
    ]);
    expect(got[0]).toEqual({
      n: 1,
      kind: "unit",
      actor: "tick",
      host: "local",
      repo: "api",
      tools: ["browser", "tool-sqlite3"],
      run: ["bun test a", "bun test b"],
      output: "/var/proofs/o.txt",
      assert: "a",
    });
    expect(got[4]?.run).toEqual(["x | y"]);
    expect(got[2]?.host).toBe("hq");
  });

  test("a continuation is part of the assert and changes no field", () => {
    const text = card(
      "C1 | kind: pre-merge | assert: first",
      "  host: x",
      "\tkind: unit",
      "    **\\[post-deploy\\]** bold",
      "  C2 | kind: unit | assert: x",
    );
    const got = records(text);
    expect(got).toHaveLength(1);
    expect(got[0]?.kind).toBe("pre-merge");
    expect(got[0]?.host).toBeNull();
    expect(got[0]?.assert).toBe(
      "first\nhost: x\nkind: unit\n**\\[post-deploy\\]** bold\nC2 | kind: unit | assert: x",
    );
  });

  test("the tracker's escaped ~/ output is stored as ~/", () => {
    const got = records(
      card(
        `C1 | kind: e2e | actor: verifier | host: hq | output: \\~/.devd/proofs/a.txt | assert: x`,
      ),
    );
    expect(got[0]?.output).toBe("~/.devd/proofs/a.txt");
  });

  test("an empty section, no section and a fenced second heading give none", () => {
    expect(records("## Acceptance criteria\n")).toEqual([]);
    expect(records("## Goal\n\ng\n")).toEqual([]);
    expect(
      records("## acceptance criteria\n\n```\n## Acceptance criteria\n```\n\n## Next\n"),
    ).toEqual([]);
  });

  test("the section ends at the next heading of any level, and a fenced heading changes nothing", () => {
    const text = [
      "## Acceptance criteria",
      "C1 | kind: unit | assert: a",
      "```",
      "## inside a fence",
      "```",
      "### Notes",
      "free prose is fine here",
    ].join("\n");
    expect(records(text)).toHaveLength(1);
  });
});

describe("readCriteria refuses, with the first error and no partial list", () => {
  const cases: [string, string, number, string | null, string][] = [
    ["the old numbered form", card("1. [unit] text"), 3, null, "not a criterion record"],
    ["an unknown kind", card("C1 | kind: post-deployed | assert: x"), 3, "kind", "unknown kind"],
    ["no kind", card("C1 | assert: x"), 3, "kind", "missing"],
    ["a bold wrapper", card("**C1 | kind: unit | assert: x**"), 3, null, "not a criterion record"],
    ["C2 first", card("C2 | kind: unit | assert: x"), 3, null, "expected C1"],
    [
      "C1 twice",
      card("C1 | kind: unit | assert: x", "C1 | kind: unit | assert: y"),
      4,
      null,
      "expected C2",
    ],
    [
      "actor after host",
      card("C1 | kind: unit | host: local | actor: verifier | assert: x"),
      3,
      "actor",
      "out of order",
    ],
    [
      "a repeated host",
      card("C1 | kind: unit | host: a | host: b | assert: x"),
      3,
      "host",
      "twice",
    ],
    ["an empty actor", card("C1 | kind: unit | actor: | assert: x"), 3, "actor", "empty"],
    [
      "post-deploy with no actor",
      card("C1 | kind: post-deploy | host: hq | output: /var/proofs/a | assert: x"),
      3,
      "actor",
      "needs",
    ],
    [
      "post-deploy with actor bot",
      card("C1 | kind: post-deploy | actor: bot | host: hq | output: /var/proofs/a | assert: x"),
      3,
      "actor",
      "unknown actor",
    ],
    [
      "post-deploy with no host",
      card("C1 | kind: post-deploy | actor: tick | output: /var/proofs/a | assert: x"),
      3,
      "host",
      "needs",
    ],
    [
      "post-deploy with no output",
      card("C1 | kind: post-deploy | actor: tick | host: hq | assert: x"),
      3,
      "output",
      "needs",
    ],
    [
      "output x.txt",
      card("C1 | kind: e2e | actor: tick | host: hq | output: x.txt | assert: x"),
      3,
      "output",
      "absolute",
    ],
    [
      "output with a space",
      card("C1 | kind: e2e | actor: tick | host: hq | output: /var/proofs/a b.txt | assert: x"),
      3,
      "output",
      "no whitespace",
    ],
    ["tools nope", card("C1 | kind: unit | tools: nope | assert: x"), 3, "tools", "nope"],
    [
      "an unclosed backtick in run",
      card("C1 | kind: unit | run: `bun test | assert: x"),
      3,
      "run",
      "not closed",
    ],
    [
      "an unknown field",
      card("C1 | kind: unit | colour: red | assert: x"),
      3,
      "colour",
      "unknown field",
    ],
    ["a host of two words", card("C1 | kind: unit | host: a b | assert: x"), 3, "host", "one word"],
    [
      "an indented line before the first record",
      card("  host: x", "C1 | kind: unit | assert: x"),
      3,
      null,
      "before the first record",
    ],
    [
      "a second heading",
      `${card("C1 | kind: unit | assert: x")}\n## Acceptance criteria\nC2 | kind: unit | assert: y\n`,
      5,
      null,
      "second Acceptance criteria",
    ],
  ];
  for (const [name, text, line, field, problem] of cases) {
    test(name, () => {
      const got = errorOf(text);
      expect(got.line).toBe(line);
      expect(got.field).toBe(field);
      expect(got.problem).toContain(problem);
      expect(readCriteria(text).ok).toBe(false);
      expect(describeCriteriaError(got)).toContain(`line ${line}`);
    });
  }

  test("a field written after assert belongs to the assert", () => {
    expect(records(card("C1 | kind: unit | assert: x | host: y"))[0]?.assert).toBe("x | host: y");
  });

  test("a record after a fault is not returned: the list is never partial", () => {
    const read = readCriteria(card("C1 | kind: unit | assert: a", "C2 | kind: nope | assert: b"));
    expect(read.ok).toBe(false);
  });
});

describe("the two real card texts", () => {
  test("each original is refused at its first numbered criterion line", () => {
    const e334 = errorOf(fixture("AGX-334.before.md"));
    expect(e334.line).toBe(31);
    expect(e334.field).toBeNull();
    expect(e334.problem).toContain("not a criterion record");
    const e335 = errorOf(fixture("AGX-335.before.md"));
    expect(e335.line).toBe(22);
    expect(e335.problem).toContain("not a criterion record");
  });

  test("the verifier list of an original is an error, not an empty list", () => {
    const stored: Pick<Store, "criteriaOf"> = {
      criteriaOf: () => ({ status: "error", reason: "x" }),
    };
    const got = storedVerifierCriteria(stored, "A-1");
    expect(got.ok).toBe(false);
  });

  test("a copy with criterion 7 wrapped in bold is refused at its line; unwrapped it reads", () => {
    const wrapped = fixture("AGX-334.wrapped.md");
    const wrapLine = wrapped.split("\n").findIndex((l) => l.startsWith("**C7 |")) + 1;
    const got = errorOf(wrapped);
    expect(got.line).toBe(wrapLine);
    expect(got.problem).toContain("not a criterion record");
    const bare = wrapped.replace(/^\*\*(C7 .*)\*\*$/m, "$1");
    expect(records(bare)).toHaveLength(7);
  });

  test("a copy with every criterion a record reads, and its verifier list is [7]", () => {
    const got = records(fixture("AGX-334.records.md"));
    expect(got).toHaveLength(7);
    expect(verifierCriteria(got)).toEqual([7]);
    expect(postDeployCriteria(got)).toEqual([7]);
    expect(hasPostDeploy(got)).toBe(true);
    expect(got[6]?.output).toBe("~/.devd/proofs/AGX-334/334-staging.txt");
    expect(verifierCriteria(records(fixture("AGX-335.records.md")))).toEqual([10]);
  });

  test("a tag in bold inside a unit assert does not reach the verifier list; a bold post-deploy assert does", () => {
    const unit = records(card("C1 | kind: unit | assert: **\\[post-deploy\\]** Staging."));
    expect(verifierCriteria(unit)).toEqual([]);
    const live = records(card(`C1 | kind: post-deploy | ${LIVE} | assert: **Staging, real UI.**`));
    expect(verifierCriteria(live)).toEqual([1]);
  });
});
