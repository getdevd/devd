/**
 * A Decided scope may be a comma list, and a tracker escape in it is refused.
 */

import { describe, expect, test } from "bun:test";
import { parseDecided, scopeParts } from "../../../src/core/card-sections.ts";
import { scopeMatches } from "../../../src/gates/review/lineage.ts";

const card = (scope: string): string =>
  `## Decided\n\nD5 | scope: ${scope} | topic: t | reason: r\n`;

function scopeOf(text: string): string {
  const res = parseDecided(card(text));
  if (!res.ok) throw new Error(JSON.stringify(res.error));
  return res.value[0]?.scope ?? "";
}

function refusal(text: string): string {
  const res = parseDecided(card(text));
  return res.ok ? "accepted" : JSON.stringify(res.error);
}

describe("comma list scope", () => {
  const LIST = "src/apps/api/**,src/packages/acmeco-sdk/**";

  test("a file under one part matches, a file under none does not", () => {
    expect(scopeMatches(LIST, "src/packages/acmeco-sdk/acmeco_sdk/brand_template/driver.py")).toBe(
      true,
    );
    expect(scopeMatches(LIST, "docs/a.md")).toBe(false);
  });

  test("a comma inside braces does not split", () => {
    expect(scopeMatches("src/{a,b}/**", "src/b/x.ts")).toBe(true);
    expect(scopeMatches("src/{a,b}/**", "b/x.ts")).toBe(false);
  });

  test("a comma inside a character class does not split", () => {
    expect(scopeMatches("src/[a,b].ts", "src/a.ts")).toBe(true);
    expect(scopeMatches("src/[a,b].ts", "b.ts")).toBe(false);
    expect(scopeParts("src/[{,]x,docs")).toEqual(["src/[{,]x", "docs"]);
  });

  test("a part with no glob character is a directory", () => {
    expect(scopeMatches("src/a,docs", "docs/x.md")).toBe(true);
    expect(scopeMatches("src/a,docs", "docsx/x.md")).toBe(false);
  });

  test("the parser accepts a list and refuses an empty or unsafe part", () => {
    expect(scopeOf(LIST)).toBe(LIST);
    expect(refusal("src/a,,src/b")).toContain("the scope has an empty part");
    expect(refusal("src/a,")).toContain("the scope has an empty part");
    expect(refusal("/abs,src/a")).toContain("the scope starts with /");
    expect(refusal("src/a,../b")).toContain("the scope has a .. segment");
  });
});

describe("tracker escapes in a scope", () => {
  test("a scope in one code span is read without the backticks", () => {
    const scope = scopeOf("`src/**/acmeco_sdk/**`");
    expect(scope).toBe("src/**/acmeco_sdk/**");
    expect(scopeMatches(scope, "src/x/acmeco_sdk/y.py")).toBe(true);
  });

  test("a backslash is refused, so an escaped star never becomes a wildcard", () => {
    expect(refusal("src/\\*\\*")).toContain("the scope has a backslash");
    expect(refusal("src/\\*.ts")).toContain("write the scope in backticks");
  });
});
