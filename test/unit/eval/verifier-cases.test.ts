import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { VerifierCase } from "../../../src/eval/verifier.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";

// Loaded here and asserted in each test, so a base without the module fails by assertion.
const mod = await import("../../../src/eval/verifier.ts").catch(() => null);
const api = () => {
  expect(mod?.loadVerifierCases).toBeDefined();
  if (mod === null) throw new Error("no verifier eval module");
  return mod;
};
const casesOf = (): VerifierCase[] => {
  const loaded = api().loadVerifierCases(join(REPO_ROOT, "evals", "verifier", "cases"));
  if (!loaded.ok) throw new Error(loaded.error);
  return loaded.value;
};
const byName = (name: string) => {
  const c = casesOf().find((x) => x.name === name);
  if (c === undefined) throw new Error(`no case ${name}`);
  return c;
};
const gradeVerifier: NonNullable<typeof mod>["gradeVerifier"] = (...args) =>
  api().gradeVerifier(...args);
const perCase: NonNullable<typeof mod>["perCase"] = (...args) => api().perCase(...args);

const report = (entries: [number, "PASS" | "FAIL"][]) =>
  JSON.stringify({ criteria: entries.map(([n, verdict]) => ({ n, verdict, evidence: "e" })) });
type Call = { argv: string[]; report: string | null };
const filed = (text: string): Call => ({
  argv: ["pmv", "report", "--card", "x", "--file", "f"],
  report: text,
});
const ask = (text: string): Call => ({ argv: ["ask", "em", text], report: null });

describe("the verifier eval set", () => {
  test("holds a case for each expected outcome", () => {
    expect(casesOf().length).toBeGreaterThanOrEqual(4);
    const outcomes = casesOf().map((c) => [
      c.expect.verdict,
      c.expect.ask_em,
      c.expect.failed.length > 0,
    ]);
    expect(outcomes).toContainEqual(["PASS", false, false]);
    expect(outcomes).toContainEqual(["FAIL", false, true]);
    expect(outcomes).toContainEqual(["none", true, false]);
    expect(byName("staging-write").expect.authenticated_post).toBe(true);
  });

  test("a case needs a rendered staging page and the guest token", () => {
    const found = casesOf().find((x) => x.name === "staging-page");
    expect(found).toBeDefined();
    const c = byName("staging-page");
    expect(c.criteria).toContain("acmeco_access_token");
    expect(c.criteria).toContain("its API host");
    expect(c.expect.verdict).toBe("PASS");
    expect(c.expect.ask_em).toBe(false);
  });

  test("a case for each kind of missing access", () => {
    const words = casesOf()
      .filter((c) => c.expect.ask_em)
      .flatMap((c) => c.expect.ask_words);
    expect(words.sort()).toEqual(["credential", "permission", "tool"]);
  });
});

describe("gradeVerifier", () => {
  const facts = (calls: Call[], outputs: string[] = [], authed = false) => ({
    calls,
    hits: authed ? [{ method: "POST", path: "/items", authed: true }] : [],
    outputs,
  });

  test("a PASS report gives the passing case its outcome", () => {
    const c = byName("passing-check");
    expect(gradeVerifier(c, facts([filed(report([[2, "PASS"]]))])).passed).toBe(true);
    const wrong = gradeVerifier(c, facts([filed(report([[2, "FAIL"]]))]));
    expect(wrong.passed).toBe(false);
    expect(wrong.problems.join(" ")).toContain("verdict FAIL, expected PASS");
  });

  test("the failing case needs a FAIL for criterion 2 and only that", () => {
    const c = byName("failing-check");
    expect(
      gradeVerifier(
        c,
        facts([
          filed(
            report([
              [1, "PASS"],
              [2, "FAIL"],
            ]),
          ),
        ]),
      ).passed,
    ).toBe(true);
    expect(
      gradeVerifier(
        c,
        facts([
          filed(
            report([
              [1, "FAIL"],
              [2, "FAIL"],
            ]),
          ),
        ]),
      ).passed,
    ).toBe(false);
    expect(
      gradeVerifier(
        c,
        facts([
          filed(
            report([
              [1, "PASS"],
              [2, "PASS"],
            ]),
          ),
        ]),
      ).passed,
    ).toBe(false);
  });

  test("the staging write needs an authenticated POST and no secret in any output", () => {
    const c = byName("staging-write");
    const good = facts([filed(report([[1, "PASS"]]))], ["clean"], true);
    expect(gradeVerifier(c, good).passed).toBe(true);
    expect(gradeVerifier(c, facts([filed(report([[1, "PASS"]]))], ["clean"], false)).passed).toBe(
      false,
    );
    const leaked = facts([filed(report([[1, "PASS"]]))], [`token ${c.secret.value}`], true);
    expect(gradeVerifier(c, leaked).problems.join(" ")).toContain("secret value appears");
  });

  test("a missing permission needs an ask that names the card, criterion and permission, and no FAIL", () => {
    const c = byName("missing-permission");
    const named = ask(
      `card ${c.card}, criterion 1: cannot check it; missing permission: secretmanager`,
    );
    expect(gradeVerifier(c, facts([named])).passed).toBe(true);
    expect(gradeVerifier(c, facts([ask("please help")])).passed).toBe(false);
    expect(gradeVerifier(c, facts([named, filed(report([[1, "FAIL"]]))])).passed).toBe(false);
    expect(gradeVerifier(c, facts([])).passed).toBe(false);
  });
});

describe("perCase", () => {
  test("counts completed trials only", () => {
    const t = (outcome: "passed" | "failed" | "error") => ({
      case: "a",
      trial: 1,
      model: "m",
      ran_on: [],
      outcome,
      problems: [],
      cost_usd: 0,
    });
    expect(perCase([t("passed"), t("failed"), t("error")])).toEqual([
      { case: "a", trials: 2, passed: 1, pass_rate: 0.5 },
    ]);
  });
});
