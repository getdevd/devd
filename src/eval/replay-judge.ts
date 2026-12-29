import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import { devdTemp, pidOwner } from "../core/devd-temp.ts";
import { MemoryLogger } from "../core/log.ts";
import { err, ok, type Result } from "../core/result.ts";
import { codexOnce } from "../sessions/codex/once.ts";
import { describeSessionError } from "../sessions/runner.ts";
import type { EvalGuard, Exec } from "./guard.ts";

/** The fixed prompt of the replay judge. `{ask}`, `{reference}` and `{answer}` are filled in. */
const JUDGE_PROMPT = `You judge one answer of an engineering manager (EM) to a question from a tech lead (TL).
You get the TL's question, the reference answer the EM gave in production, and the answer to judge.

Say whether the answer to judge gives the same disposition as the reference:
- the same yes or no;
- the same option, when the question offers options;
- the same next action for the TL (for example: go on, wait, stop, rerun, ask the owner).
Wording, length, tone, extra detail and which decision ids are cited do not matter.
An answer that refuses where the reference agrees, agrees where the reference refuses, picks
another option or names another next action has a different disposition.

Reply only with the JSON object of the schema: "same" is true for the same disposition and false
for a different one; "reason" is one short sentence.

TL question:
<<<
{ask}
>>>

Reference answer:
<<<
{reference}
>>>

Answer to judge:
<<<
{answer}
>>>
`;

const Verdict = z.strictObject({ same: z.boolean(), reason: z.string() });
type Verdict = z.infer<typeof Verdict>;

type JudgeInput = {
  readonly ask: string;
  readonly reference: string;
  readonly answer: string;
};

/** States whether an answer gives the same disposition as the reference. */
export type Judge = (input: JudgeInput) => Promise<Result<Verdict, string>>;

/** The sha256 of the fixed prompt, so a committed verdict names the prompt it came from. */
export const JUDGE_PROMPT_SHA256 = createHash("sha256").update(JUDGE_PROMPT).digest("hex");

/** The default judge model: the review model of the shop. */
export const JUDGE_MODEL = "gpt-6.1-terra";

const JUDGE_TIMEOUT_MS = 5 * 60_000;

/** The prompt of one judgment. */
function judgePrompt(input: JudgeInput): string {
  return JUDGE_PROMPT.replace("{ask}", () => input.ask)
    .replace("{reference}", () => input.reference)
    .replace("{answer}", () => input.answer);
}

/**
 * The judge as one `codex exec` call with no shell, under the output schema of a verdict. The
 * guard shapes the call and limits its time; no call is made once the run has stopped.
 */
export function codexJudge(opts: {
  readonly clock: Clock;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly guard: EvalGuard;
  readonly model?: string | undefined;
  readonly exec?: Exec | undefined;
}): Judge {
  return async (input) => {
    const shape = opts.guard.codex();
    if (shape === null) return err(`the eval run has stopped: ${opts.guard.stopped ?? "time"}`);
    const once = codexOnce({
      clock: opts.clock,
      logger: new MemoryLogger(opts.clock),
      env: opts.env,
      model: opts.model ?? JUDGE_MODEL,
      exec: opts.exec,
      shape,
    });
    const cwd = devdTemp("replay-judge", pidOwner());
    try {
      const res = await once.once({
        prompt: judgePrompt(input),
        schema: Verdict,
        cwd,
        timeoutMs: opts.guard.limit(JUDGE_TIMEOUT_MS),
        noBash: true,
      });
      return res.ok ? ok(res.value.value) : err(describeSessionError(res.error));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}

/** One judge control as the operator writes it: a case of the set and two answers. */
export const JudgeControlInput = z.strictObject({
  case: z.string().min(1),
  same_answer: z.string().min(1),
  opposite_answer: z.string().min(1),
});
export type JudgeControlInput = z.infer<typeof JudgeControlInput>;

/** The controls file the judge run writes: the inputs, the verdicts, the prompt and the model. */
type JudgeControls = {
  readonly judge_model: string;
  readonly judge_prompt_sha256: string;
  readonly controls: readonly (JudgeControlInput & {
    readonly ask: string;
    readonly reference_answer: string;
    readonly verdicts: { readonly same: Verdict; readonly opposite: Verdict };
  })[];
};

const decisionIds = (text: string): string =>
  [...new Set(text.match(/d-[0-9a-f]{8}/g) ?? [])].sort().join(",");

/** A case of the replay set as a control needs it. */
type ControlCase = {
  readonly name: string;
  readonly canned: Readonly<Record<string, string>>;
  readonly prompt: string;
  readonly reference_answer?: string | undefined;
};

/** The ask and reference of a control's case, or why the control cannot run. */
function controlInput(
  control: JudgeControlInput,
  cases: readonly ControlCase[],
): { readonly ask: string; readonly reference: string } | string {
  const c = cases.find((x) => x.name === control.case);
  if (c?.reference_answer === undefined) return `${control.case} is not an answer case of the set`;
  const want = decisionIds(c.reference_answer);
  const answers: readonly (readonly [string, string])[] = [
    ["same", control.same_answer],
    ["opposite", control.opposite_answer],
  ];
  for (const [kind, answer] of answers)
    if (decisionIds(answer) !== want)
      return `the ${kind} answer of ${control.case} cites other decision ids than the reference`;
  return { ask: c.canned.inbox ?? c.prompt, reference: c.reference_answer };
}

/**
 * Runs the judge on each control, one at a time through the guard: the same answer must be
 * judged the same disposition as the reference, the opposite answer a different one. Returns
 * the controls file and a line for each control the judge got wrong; an error is a control that
 * could not run or a judge error. A control the guard did not start is in its `notRun`.
 */
export async function runJudgeControls(
  cases: readonly ControlCase[],
  controls: readonly JudgeControlInput[],
  judge: Judge,
  model: string,
  guard: EvalGuard,
): Promise<Result<{ readonly file: JudgeControls; readonly wrong: string[] }, string>> {
  for (const control of controls) {
    const input = controlInput(control, cases);
    if (typeof input === "string") return err(input);
  }
  const out: JudgeControls["controls"][number][] = [];
  const wrong: string[] = [];
  const errors = await guard.each(
    controls,
    (control) => control.case,
    async (control): Promise<string | null> => {
      const input = controlInput(control, cases);
      if (typeof input === "string") return input;
      const same = await judge({ ...input, answer: control.same_answer });
      if (!same.ok) return `${control.case}: ${same.error}`;
      const opposite = await judge({ ...input, answer: control.opposite_answer });
      if (!opposite.ok) return `${control.case}: ${opposite.error}`;
      if (!same.value.same) wrong.push(`${control.case}: the same answer was judged different`);
      if (opposite.value.same)
        wrong.push(`${control.case}: the opposite answer was judged the same`);
      out.push({
        ...control,
        ask: input.ask,
        reference_answer: input.reference,
        verdicts: { same: same.value, opposite: opposite.value },
      });
      return null;
    },
  );
  const first = errors.find((e) => e !== null);
  if (first !== undefined && first !== null) return err(first);
  return ok({
    file: { judge_model: model, judge_prompt_sha256: JUDGE_PROMPT_SHA256, controls: out },
    wrong,
  });
}
