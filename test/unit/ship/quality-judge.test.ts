import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Loads the module inside the test, so a base without it fails by assertion. */
async function judgeModule() {
  const mod = await import("../../../src/ship/quality-judge.ts").catch(() => null);
  expect(mod?.judgeLanded).toBeDefined();
  if (mod === null) throw new Error("the judge module is missing");
  return mod;
}

const CARD = "Add a\nFiles: a.ts, a.test.ts";
const DIFF_A = "diff --git a/a.ts b/a.ts\n+export const a = 1;\n\\ No newline\n";
const DIFF_B = `${DIFF_A}diff --git a/b.ts b/b.ts\n+export const b = 2;\n`;

const reply = (over: Record<string, unknown> = {}) => ({
  message: JSON.stringify({
    scope: 5,
    scope_reason: "only a.ts and a.test.ts",
    simplicity: 4,
    simplicity_reason: "small",
    test_quality: 4,
    test_quality_reason: "covers the case",
    ...over,
  }),
  usage: null,
});

function setup(respond: () => ReturnType<FakeReviewer["respond"]>) {
  const store = Store.open(join(tempDir(), "devd.db"), new FakeClock(7_000));
  if (!store.ok) throw new Error("store");
  return { store: store.value, reviewer: new FakeReviewer(respond) };
}

const NULLS = {
  scope: null,
  simplicity: null,
  test_quality: null,
  scope_reason: null,
  simplicity_reason: null,
  test_quality_reason: null,
};

describe("quality judge", () => {
  test("an in-scope diff: the input holds the card and the diff, the reply is stored in full", async () => {
    const { judgeLanded } = await judgeModule();
    const t = setup(() => ok(reply()));
    await judgeLanded(t.store, t.reviewer, { card: "A-1", cardText: CARD, diff: DIFF_A });
    expect(t.reviewer.prompts).toHaveLength(1);
    expect(t.reviewer.prompts[0]).toContain(CARD);
    expect(t.reviewer.prompts[0]).toContain(DIFF_A);
    expect(t.store.qualityScore("A-1")).toEqual({
      card_id: "A-1",
      scope: 5,
      scope_reason: "only a.ts and a.test.ts",
      simplicity: 4,
      simplicity_reason: "small",
      test_quality: 4,
      test_quality_reason: "covers the case",
      error: null,
      judge_model: "fake-model-1",
      rubric_version: "1",
      at: 7_000,
    });
  });

  test("an out-of-scope file: the scope is the reply's value and its reason names the file", async () => {
    const { judgeLanded } = await judgeModule();
    const t = setup(() =>
      ok(reply({ scope: 2, scope_reason: "b.ts is outside the card's files" })),
    );
    await judgeLanded(t.store, t.reviewer, { card: "A-1", cardText: CARD, diff: DIFF_B });
    const row = t.store.qualityScore("A-1");
    expect(row?.scope).toBe(2);
    expect(row?.scope_reason).toContain("b.ts");
  });

  test("a score of 0 or 6 in any dimension stores null scores with the error", async () => {
    const { judgeLanded } = await judgeModule();
    for (const key of ["scope", "simplicity", "test_quality"]) {
      for (const bad of [0, 6]) {
        const t = setup(() => ok(reply({ [key]: bad })));
        await judgeLanded(t.store, t.reviewer, { card: "A-1", cardText: CARD, diff: DIFF_A });
        const row = t.store.qualityScore("A-1");
        expect(row).toMatchObject({ ...NULLS, judge_model: "fake-model-1" });
        expect(row?.error).toContain(key);
      }
    }
  });

  test("a failed or thrown call stores null scores with the error", async () => {
    const { judgeLanded } = await judgeModule();
    const failed = setup(() => ({
      ok: false,
      error: { kind: "timed-out", detail: "no answer", usage: null },
    }));
    await judgeLanded(failed.store, failed.reviewer, { card: "A-1", cardText: CARD, diff: DIFF_A });
    expect(failed.store.qualityScore("A-1")).toMatchObject({
      ...NULLS,
      error: "timed-out: no answer",
    });

    const thrown = setup(() => {
      throw new Error("boom");
    });
    await judgeLanded(thrown.store, thrown.reviewer, { card: "A-1", cardText: CARD, diff: DIFF_A });
    expect(thrown.store.qualityScore("A-1")).toMatchObject({ ...NULLS, error: "boom" });
  });
});

describe("quality judge structured result", () => {
  const GOOD = {
    scope: 5,
    scope_reason: "a",
    simplicity: 4,
    simplicity_reason: "b",
    test_quality: 3,
    test_quality_reason: "c",
  };
  const run = async (res: { message: string; structured?: unknown }) => {
    const { judgeLanded, JUDGE_SCHEMA } = await import("../../../src/ship/quality-judge.ts");
    const t = setup(() => ok({ usage: null, ...res }));
    t.reviewer.autoStructure = false;
    await judgeLanded(t.store, t.reviewer, { card: "A-1", cardText: CARD, diff: DIFF_A });
    return { ...t, JUDGE_SCHEMA };
  };

  test("the options hold the schema, whose fields and types match the reply", async () => {
    const t = await run({ message: "", structured: GOOD });
    expect(t.reviewer.optionsGiven[0]?.schema).toBeDefined();
    const schema = t.JUDGE_SCHEMA ?? { required: [], properties: {} };
    expect(t.reviewer.optionsGiven[0]?.schema).toBe(schema);
    expect(schema.required.sort()).toEqual(Object.keys(GOOD).sort());
    const types = Object.fromEntries(
      Object.entries(schema.properties).map(([k, v]) => [k, v.type]),
    );
    expect(types).toEqual({
      scope: "integer",
      scope_reason: "string",
      simplicity: "integer",
      simplicity_reason: "string",
      test_quality: "integer",
      test_quality_reason: "string",
    });
  });

  test("a valid structured result stores the scores", async () => {
    const t = await run({ message: "", structured: GOOD });
    expect(t.store.qualityScore("A-1")).toMatchObject({ ...GOOD, error: null });
  });

  const bad: [string, { message: string; structured?: unknown }, string][] = [
    [
      "missing field",
      {
        message: "",
        structured: { ...GOOD, scope: undefined, scope_reason: "sk-live-credential-12345" },
      },
      "scope",
    ],
    [
      "unknown field named like a credential",
      { message: "", structured: { ...GOOD, "sk-live-credential-12345": 1 } },
      "unrecognized",
    ],
    [
      "wrong type",
      { message: "", structured: { ...GOOD, simplicity: "sk-live-credential-12345" } },
      "simplicity",
    ],
    ["no structured part", { message: JSON.stringify(GOOD) }, "no structured part"],
  ];
  for (const [name, res, text] of bad) {
    test(`${name}: null scores with the error`, async () => {
      const t = await run(res);
      const row = t.store.qualityScore("A-1");
      expect(row).toMatchObject(NULLS);
      expect(row?.error).toContain(text);
      expect(row?.error).not.toContain("sk-live-credential");
    });
  }
});
