/** The Targets lines of a card: parsing and the comparison of a value with its limit. */

import { describe, expect, test } from "bun:test";
import { evaluate, parseTargets, type Reading } from "../../../src/metrics/targets.ts";

const percent = (value: number): Reading => ({ kind: "value", value, unit: "percent" });
const lineOf = (text: string) => {
  const [line] = parseTargets(`## Targets\n${text}\n`);
  if (line === undefined) throw new Error("no line");
  return line;
};

describe("targets", () => {
  test("a percent below the limit is not met, though it rounds up to the limit", () => {
    const line = lineOf("- Fixes | metric: m | limit: at least 80% | window: 28d");
    const r = evaluate(line, () => percent(79.96));
    expect(r.status).toBe("not met");
    expect(r.text).toBe("Fixes: 80%, limit at least 80%, window 28d, not met");
  });

  test("a value equal to the limit is met for both bounds", () => {
    const most = lineOf("- A | metric: m | limit: at most 5 | window: 7d");
    const least = lineOf("- B | metric: m | limit: at least 5 | window: 7d");
    const five: Reading = { kind: "value", value: 5, unit: "count" };
    expect(evaluate(most, () => five).status).toBe("met");
    expect(evaluate(least, () => five).status).toBe("met");
  });

  test("a bullet with * and a line in a fenced block", () => {
    const lines = parseTargets(
      "## Targets\n* A | metric: m | limit: none | window: 7d\n```\n- B | metric: m | limit: none | window: 7d\n```\n",
    );
    expect(lines.map((l) => l.name)).toEqual(["A"]);
  });

  test("two lines with the same name are both kept", () => {
    const lines = parseTargets(
      "## Targets\n- A | metric: m | limit: none | window: 7d\n- A | metric: n | limit: none | window: 7d\n",
    );
    expect(lines).toHaveLength(2);
  });
});
