/**
 * Run one whole harness trial: start the trial, send the prompt, run the hidden
 * check, write the report. Every process goes through the injected `run`.
 */

import { type Evidence, evaluate, type Verdict } from "./checks.ts";
import { type CollectOpts, collectEvidence, hiddenRunner } from "./collect.ts";
import type { FixtureManifest, Run } from "./fixture.ts";
import { type PromptResult, sendPrompt } from "./prompt.ts";
import type { Provenance } from "./provenance.ts";
import { startTrial, type Trial, writeReport } from "./trial.ts";

const CHECK_TIMEOUT_S = 60;

export interface TrialResult {
  trial: Trial;
  prompt: PromptResult;
  check: { exit: number; seconds: number };
}

export async function runTrial(
  opts: {
    manifest: FixtureManifest;
    root: string;
    runId?: string;
    prompt: string;
    limit_s: number;
    /** Absolute path of the hidden check script. */
    check: string;
    provenance: Provenance;
    reportPath: string;
    claude?: string;
    /** The real collector: reads a store copy and git. */
    collector?: Omit<CollectOpts, "runId" | "repo" | "base" | "hidden" | "run" | "storePath"> & {
      /** Puts a copy of the test machine's store on this machine and returns its path. */
      storePath: (trial: Trial) => Promise<string>;
      hiddenCmd?: string[];
    };
    /** Gathers the evidence for `evaluate`; called once after the hidden check. Overrides `collector`. */
    collect?: (trial: Trial, check: { exit: number; seconds: number }) => Promise<Evidence>;
  },
  run: Run,
): Promise<TrialResult> {
  const trial = await startTrial(
    {
      manifest: opts.manifest,
      root: opts.root,
      ...(opts.runId === undefined ? {} : { runId: opts.runId }),
    },
    run,
  );
  const prompt = await sendPrompt(
    {
      trial,
      prompt: opts.prompt,
      limit_s: opts.limit_s,
      ...(opts.claude === undefined ? {} : { claude: opts.claude }),
    },
    run,
  );
  const res = await run(
    ["env", `RUN_ID=${trial.run_id}`, `WORK_DIR=${trial.work}`, "bun", opts.check],
    { cwd: trial.work, timeout_s: CHECK_TIMEOUT_S },
  );
  const check = { exit: res.exit, seconds: res.seconds };
  const steps = {
    prompt: {
      exit: prompt.exit,
      seconds: prompt.seconds,
      timed_out: prompt.timed_out,
      tokens: prompt.tokens,
    },
    check,
  };
  let result: Verdict | undefined;
  let sessions: string[] | undefined;
  const c = opts.collector;
  const collect =
    opts.collect ??
    (c === undefined
      ? undefined
      : async (t: Trial) =>
          collectEvidence({
            ...c,
            storePath: await c.storePath(t),
            runId: t.run_id,
            run,
            repo: t.work,
            base: t.fixture.sha,
            hidden: hiddenRunner(run, t.work, c.hiddenCmd ?? ["bun", opts.check], t.run_id),
          }));
  if (collect) {
    try {
      const evidence = await collect(trial, check);
      result = evaluate(evidence);
      const ids = evidence.sessions;
      if (
        Array.isArray(ids) &&
        ids.length > 0 &&
        ids.every((id) => typeof id === "string" && id !== "")
      ) {
        sessions = [...ids];
      }
    } catch (err) {
      writeReport(trial, opts.reportPath, opts.provenance, { pass: false, checks: [] }, steps);
      throw err;
    }
  }
  writeReport(trial, opts.reportPath, opts.provenance, result, steps, sessions);
  return { trial, prompt, check };
}
