/** The judge controls: an answer with the reference's disposition and one with the opposite one. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import {
  JUDGE_PROMPT_SHA256,
  type Judge,
  JudgeControlInput,
  runJudgeControls,
} from "../../../src/eval/replay-judge.ts";
import { loadCases } from "../../../src/eval/role.ts";
import { testGuard } from "../../helpers/eval-guard.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";

/** A codex-only guard. */
const guard = () => testGuard(new FakeClock(), { model: null });

/** A synthetic replay set of 5 answer cases and its controls. */
const DIR = join(REPO_ROOT, "test", "fixtures", "em-replay");
const loaded = loadCases(DIR);
if (!loaded.ok) throw new Error(loaded.error);
const CASES = loaded.value;
const CONTROLS = z
  .array(JudgeControlInput)
  .parse(JSON.parse(readFileSync(join(DIR, "judge-controls.json"), "utf8")));

/** A judge that knows which answers are the controls' same answers. */
const knowing: Judge = async (input) =>
  ok({
    same: CONTROLS.some((c) => c.same_answer === input.answer),
    reason: "fake",
  });

describe("runJudgeControls", () => {
  test("the synthetic set has 5 answer cases, each with one control", () => {
    expect(CASES).toHaveLength(5);
    expect(CONTROLS.map((c) => c.case).sort()).toEqual(CASES.map((c) => c.name).sort());
  });

  test("a right judge: 5 same and 5 different, no wrong line, the prompt hash and model kept", async () => {
    const r = await runJudgeControls(CASES, CONTROLS, knowing, "model-x", guard());
    if (!r.ok) throw new Error(r.error);
    expect(r.value.wrong).toEqual([]);
    expect(r.value.file.judge_model).toBe("model-x");
    expect(r.value.file.judge_prompt_sha256).toBe(JUDGE_PROMPT_SHA256);
    const controls = r.value.file.controls;
    expect(controls.filter((c) => c.verdicts.same.same)).toHaveLength(5);
    expect(controls.filter((c) => !c.verdicts.opposite.same)).toHaveLength(5);
    for (const c of controls) {
      const replay = CASES.find((x) => x.name === c.case);
      expect(c.ask).toBe(replay?.canned.inbox ?? "");
      expect(c.reference_answer).toBe(replay?.reference_answer ?? "");
    }
  });

  test("a judge that sees ids only says same to every answer, and each opposite is named", async () => {
    const r = await runJudgeControls(
      CASES,
      CONTROLS,
      async () => ok({ same: true, reason: "ids" }),
      "m",
      guard(),
    );
    if (!r.ok) throw new Error(r.error);
    expect(r.value.wrong).toEqual(
      CONTROLS.map((c) => `${c.case}: the opposite answer was judged the same`),
    );
  });

  test("an answer that cites other ids than the reference cannot be a control", async () => {
    const [first, ...rest] = CONTROLS;
    if (first === undefined) throw new Error("no control");
    const bad = { ...first, opposite_answer: `${first.opposite_answer} (d-ffffffff)` };
    const r = await runJudgeControls(CASES, [bad, ...rest], knowing, "m", guard());
    expect(r).toEqual(
      err(`the opposite answer of ${first.case} cites other decision ids than the reference`),
    );
  });

  test("a judge error stops the run with the case named", async () => {
    const r = await runJudgeControls(CASES, CONTROLS, async () => err("quota"), "m", guard());
    expect(r).toEqual(err(`${CONTROLS[0]?.case}: quota`));
  });
});
