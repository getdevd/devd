import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { VERSION } from "../core/version.ts";
import { rolePromptParts } from "../sessions/roles.ts";
import { type EngineerOptions, readEngineerCase, runEngineerCase } from "./engineer.ts";
import { EngineerCase } from "./engineer-case.ts";
import {
  EngineerSuiteReport,
  engineerPlan,
  type SuiteTrial,
  summarizeEngineers,
} from "./engineer-report.ts";
import { judgeCases, majorityDelta } from "./majority.ts";

export async function runEngineerSuite(
  options: EngineerOptions & {
    cases: string;
    trials: 1 | 3;
    baselineRole?: string | undefined;
    candidateRole?: string | undefined;
  },
) {
  const cases = readdirSync(options.cases)
    .filter((p) => p.endsWith(".json"))
    .sort()
    .map((p) => EngineerCase.parse(readEngineerCase(join(options.cases, p))));
  if (cases.length === 0 || new Set(cases.map((c) => c.name)).size !== cases.length)
    throw new Error("cases must be nonempty with unique names");
  const out = resolve(options.out);
  mkdirSync(out, { recursive: false });
  const current = Object.values(rolePromptParts("engineer")).join("\n");
  const roles = {
    baseline:
      options.baselineRole === undefined ? current : readFileSync(options.baselineRole, "utf8"),
    candidate:
      options.candidateRole === undefined ? current : readFileSync(options.candidateRole, "utf8"),
  };
  for (const [name, role] of Object.entries(roles)) {
    if (role.trim().length === 0) throw new Error(`${name} role is empty`);
    writeFileSync(join(out, `${name}-role.md`), role);
  }
  const plan = engineerPlan(
    cases.map((c) => c.name),
    options.trials,
    options.baselineRole !== undefined,
  );
  const trials: SuiteTrial[] = [];
  const snapshot = (complete: boolean) => {
    const stopped = options.guard.stopRecord();
    const summaries = summarizeEngineers(trials);
    const baseline = summaries.find((s) => s.variant === "baseline");
    const candidate = summaries.find((s) => s.variant === "candidate");
    const majorities = judgeCases(trials, options.trials);
    const report = EngineerSuiteReport.parse({
      version: 1,
      harness_version: VERSION,
      complete: complete && stopped === null,
      ...(stopped === null ? {} : { stopped }),
      mode: options.trials === 3 ? "repeated" : "screen",
      model: options.model,
      image: options.image,
      corpus_hash: createHash("sha256").update(JSON.stringify(cases)).digest("hex"),
      plan,
      trials,
      summaries,
      cases: majorities,
      delta:
        baseline === undefined || candidate === undefined
          ? null
          : {
              passed: majorityDelta(majorities),
              trials_passed: candidate.passed - baseline.passed,
              duration_ms: candidate.duration_ms - baseline.duration_ms,
              grade_passes: Object.fromEntries(
                Object.entries(candidate.grade_passes).map(([k, v]) => [
                  k,
                  v - (baseline.grade_passes[k] ?? 0),
                ]),
              ),
              tokens: Object.fromEntries(
                Object.keys(candidate.tokens).map((k) => {
                  const a = candidate.tokens[k]?.total;
                  const b = baseline.tokens[k]?.total;
                  return [k, a == null || b == null ? null : a - b];
                }),
              ),
            },
    });
    writeFileSync(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    return report;
  };
  snapshot(false);
  await options.guard.each(
    plan,
    (step) => `${step.case}-${step.variant}-${step.attempt}`,
    async (step) => {
      const c = cases.find((c) => c.name === step.case);
      if (c === undefined) throw new Error("case missing from plan");
      const result = await runEngineerCase(c, {
        ...options,
        out: join(out, `${step.case}-${step.variant}-${step.attempt}`),
        promptOverride: roles[step.variant],
      });
      trials.push({ variant: step.variant, attempt: step.attempt, result });
      snapshot(false);
    },
  );
  return snapshot(true);
}
