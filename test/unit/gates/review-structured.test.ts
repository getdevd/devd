import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { runReview } from "../../../src/gates/review/gate.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { tempDir } from "../../helpers/tmp.ts";

const FINDING = {
  severity: "major",
  file: "src/a.ts",
  line: 3,
  problem: "wrong",
  fix: "change it",
  criterion_ref: "C1",
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: null,
  also: [],
};
/** Loads the schema inside the test, so a base without it fails by assertion. */
async function verdictModule() {
  const mod = await import("../../../src/gates/review/verdict.ts").catch(() => null);
  expect(mod?.VERDICT_SCHEMA).toBeDefined();
  if (mod === null) throw new Error("the verdict module is missing");
  return mod;
}

const BASE = "a".repeat(40);
const TREE = "b".repeat(40);
const SECRET = "sk-live-credential-12345";
const GOOD = { verdict: "FAIL", findings: [FINDING] };

async function setup(reply: object) {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const result = VerifyResult.parse({
    card_id: "A-1",
    base_commit: BASE,
    head_commit: BASE,
    tree_id: TREE,
    passed: true,
    error_code: null,
    detail: null,
    class: "fix_check",
    reason: null,
    fix_check: null,
    base_outcomes: null,
    head_outcomes: null,
    attempt: 1,
    duration_ms: 1,
    verified_at: 1,
  });
  store.putVerification(
    {
      card_id: CardId.parse("A-1"),
      base_commit: BASE,
      tree_id: TREE,
      passed: true,
      verified_at: 1,
      result,
    },
    "static",
  );
  const reviewer = new FakeReviewer(() => ok({ message: "", usage: null, ...reply }));
  reviewer.autoStructure = false;
  const run = () =>
    runReview(
      { card: "A-1", repo: "/none", baseBranch: undefined },
      {
        store,
        clock,
        logger: new MemoryLogger(clock),
        reviewer,
        verifyResults: { find: () => null },
        lockDir: tempDir(),
        readCard: async () =>
          ok({
            id: "A-1",
            title: "t",
            description: "x\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: works\n",
          }),
        readChange: async () =>
          ok({
            baseCommit: BASE,
            headCommit: BASE,
            headTree: TREE,
            diff: "diff --git a/src/a.ts b/src/a.ts\n+x\n",
            files: [],
            omitted: [],
          }),
      },
    );
  return { store, reviewer, run };
}

describe("code review structured result", () => {
  test("the options hold the schema, whose fields and types match Verdict", async () => {
    const { VERDICT_SCHEMA } = await verdictModule();
    const t = await setup({ structured: GOOD });
    await t.run();
    expect(t.reviewer.optionsGiven[0]?.schema).toBe(VERDICT_SCHEMA);
    expect(VERDICT_SCHEMA.required).toEqual(["verdict", "findings"]);
    expect(VERDICT_SCHEMA.properties.verdict).toEqual({ type: "string", enum: ["PASS", "FAIL"] });
    const item = VERDICT_SCHEMA.properties.findings.items;
    expect(VERDICT_SCHEMA.properties.findings.type).toBe("array");
    expect(item.required).toEqual([
      "severity",
      "file",
      "line",
      "problem",
      "fix",
      "criterion_ref",
      "decided_ref",
      "prior_ref",
      "caused_by_fix",
      "unrequested_edit",
      "evidence",
      "also",
    ]);
    const types = Object.fromEntries(Object.entries(item.properties).map(([k, v]) => [k, v.type]));
    expect(types).toEqual({
      severity: "string",
      file: "string",
      line: "integer",
      problem: "string",
      fix: "string",
      criterion_ref: ["string", "null"],
      decided_ref: ["string", "null"],
      prior_ref: ["string", "null"],
      caused_by_fix: "boolean",
      unrequested_edit: "boolean",
      evidence: ["string", "null"],
      also: "array",
    });
    expect(item.properties.also.items.required).toEqual(["file", "line"]);
    expect(item.properties.also.items.properties.file.type).toBe("string");
    expect(item.properties.also.items.properties.line.type).toBe("integer");
  });

  test("the review.call event logs the changed paths of the reviewed diff", async () => {
    const t = await setup({ structured: GOOD });
    await t.run();
    const call = t.store.eventsOfKind("review.call").at(-1);
    expect(call?.data.paths).toEqual(["src/a.ts"]);
  });

  test("a valid structured result is stored as the verdict", async () => {
    const t = await setup({ structured: GOOD });
    const res = await t.run();
    expect(res.ok && res.value.kind).toBe("verdict");
    const rows = t.store.reviewVerdictsForCard("A-1");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.verdict).toBe("FAIL");
    const stored = JSON.parse(rows[0]?.findings ?? "[]");
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      severity: "major",
      file: "src/a.ts",
      line: 3,
      problem: "wrong",
      fix: "change it",
      criterion_ref: "C1",
    });
  });

  const bad: [string, object, string][] = [
    ["missing findings", { structured: { verdict: "PASS", [SECRET]: 1 } }, "findings"],
    [
      "unknown field named like a credential",
      { structured: { ...GOOD, [SECRET]: 1 } },
      "unrecognized",
    ],
    [
      "wrong type",
      { structured: { findings: [{ ...FINDING, line: "3", problem: SECRET }] } },
      "line",
    ],
    ["no structured part", { message: JSON.stringify(GOOD) }, "no structured part"],
  ];
  for (const [name, reply, text] of bad) {
    test(`${name}: no-verdict and nothing stored`, async () => {
      const t = await setup(reply);
      const res = await t.run();
      const reason = res.ok && res.value.kind === "no-verdict" ? res.value.reason : "";
      expect(reason).toContain("invalid verdict");
      expect(reason).toContain(text);
      expect(reason).not.toContain(SECRET);
      expect(t.store.reviewVerdictsForCard("A-1")).toHaveLength(0);
    });
  }
});

describe("review result schema is strict-output ready", () => {
  type Obj = {
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties: boolean;
  };
  /** True when every property is required and no extra key is allowed. */
  const strict = (o: Obj) =>
    Object.keys(o.properties).every((k) => o.required.includes(k)) &&
    o.additionalProperties === false;

  test("every property is required and extra keys are refused at both levels", async () => {
    const { VERDICT_SCHEMA } = await verdictModule();
    expect(strict(VERDICT_SCHEMA)).toBe(true);
    expect(strict(VERDICT_SCHEMA.properties.findings.items)).toBe(true);
  });

  test("guard control: without verdict in required the check fails", async () => {
    const { VERDICT_SCHEMA } = await verdictModule();
    const broken = { ...VERDICT_SCHEMA, required: ["findings"] };
    expect(strict(broken)).toBe(false);
  });

  test("replies with verdict, without verdict, and with an unknown key", async () => {
    const { verdictOfStructured } = await import("../../../src/gates/review/verdict.ts");
    expect("verdict" in verdictOfStructured({ verdict: "PASS", findings: [] })).toBe(true);
    expect("verdict" in verdictOfStructured({ findings: [FINDING] })).toBe(true);
    expect("invalid" in verdictOfStructured({ findings: [], extra: 1 })).toBe(true);
  });

  test("a reply verdict of PASS with a blocker finding still gives FAIL", async () => {
    const t = await setup({
      structured: { verdict: "PASS", findings: [{ ...FINDING, severity: "blocker" }] },
    });
    await t.run();
    expect(t.store.reviewVerdictsForCard("A-1")[0]?.verdict).toBe("FAIL");
  });
});
