import { describe, expect, test } from "bun:test";

const load = () => import("../../../src/core/decisions.ts");

const HEADER = "# Decisions";
const SHARED = "- Shared. (decision d-00000001, added 2026-11-01)";
const EM = "- For EM. (decision d-00000002, added 2026-11-01, scope em)";
const TL = "- For TL. (decision d-00000003, added 2026-11-01, scope tl)";

describe("the scope of a decision", () => {
  test("the tag round-trips with scope and until; an old line has no scope", async () => {
    const { decisionLine, parseDecisionLine } = await load();
    const line = decisionLine("Do x.", "d-0a1b2c3d", "2026-11-25", "2026-12-01T00:00:00Z", "tl");
    expect(line).toBe(
      "- Do x. (decision d-0a1b2c3d, added 2026-11-25, scope tl, until 2026-12-01T00:00:00Z)",
    );
    expect(parseDecisionLine(line)).toEqual({
      text: "Do x.",
      id: "d-0a1b2c3d",
      added: "2026-11-25",
      scope: "tl",
      until: "2026-12-01T00:00:00Z",
    });
    expect(parseDecisionLine(SHARED)?.scope).toBeNull();
    expect(parseDecisionLine(decisionLine("Do x.", "d-0a1b2c3d", "2026-11-25", null))?.scope).toBe(
      null,
    );
  });

  test("the filter keeps header, shared and own lines", async () => {
    const mod = await load();
    expect(mod.decisionsForRole).toBeDefined();
    const { decisionsForRole } = mod;
    const text = [HEADER, SHARED, EM, TL, ""].join("\n");
    expect(decisionsForRole(text, "tl")).toBe([HEADER, SHARED, TL, ""].join("\n"));
    expect(decisionsForRole(text, "engineer")).toBe([HEADER, SHARED, ""].join("\n"));
  });

  test("the expiry takes a scoped line past its until, as an untagged one", async () => {
    const { withoutExpired } = await load();
    const old =
      "- Old. (decision d-0000000a, added 2026-11-01, scope tl, until 2026-11-02T00:00:00Z)";
    const r = withoutExpired(`${SHARED}\n${old}\n`, Date.parse("2026-11-03T00:00:00Z"));
    expect(r.text).toBe(`${SHARED}\n`);
    expect(r.expired.map((e) => e.decision.id)).toEqual(["d-0000000a"]);
  });
});
