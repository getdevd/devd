import { describe, expect, test } from "bun:test";
import { checkReport } from "../../../src/pmv/report.ts";

const pass = (n: number, proof: object = { command: "true", output: "ok" }) => ({
  n,
  verdict: "PASS",
  evidence: "e",
  ...proof,
});

describe("checkReport with entries that are not the verifier's", () => {
  test("keeps the wanted entry and lists the others", () => {
    const r = checkReport({ criteria: [pass(1), pass(2), pass(3)] }, [3]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.criteria.map((c) => c.n)).toEqual([3]);
    expect(r.value.ignored).toEqual([1, 2]);
    expect(r.value.verdict).toBe("PASS");
  });

  test("an extra entry without proof does not sink the report", () => {
    expect(checkReport({ criteria: [pass(1, {}), pass(3)] }, [3]).ok).toBe(true);
  });

  test("a report with no wanted entry is still refused", () => {
    const r = checkReport({ criteria: [pass(1), pass(2)] }, [3]);
    expect(r).toEqual({ ok: false, error: "no entry for criterion 3" });
  });

  test("a repeated wanted entry is still refused", () => {
    expect(checkReport({ criteria: [pass(3), pass(3)] }, [3]).ok).toBe(false);
  });

  test("a PASS without a command is still refused", () => {
    expect(checkReport({ criteria: [pass(3, { output: "ok" })] }, [3]).ok).toBe(false);
  });

  test("a CANNOT_JUDGE without cause is still refused", () => {
    const entry = { n: 3, verdict: "CANNOT_JUDGE", evidence: "e" };
    expect(checkReport({ criteria: [entry] }, [3]).ok).toBe(false);
  });
});
