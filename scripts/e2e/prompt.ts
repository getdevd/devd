/**
 * Send one prompt to Claude with `claude -p` inside the trial HOME and worktree,
 * under a time limit. The prompt text stays out of the log. The module never reads
 * or writes any Claude login.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Run } from "./fixture.ts";
import type { Trial } from "./trial.ts";

export interface PromptResult {
  exit: number;
  seconds: number;
  timed_out: boolean;
  log_path: string;
  tokens: { input: number; output: number } | null;
}

const count = z.number().int().nonnegative();
const Output = z.object({ usage: z.object({ input_tokens: count, output_tokens: count }) });

/** Read the token use from the JSON the prompt prints; null when it is not usable. */
function parseTokens(stdout: string): PromptResult["tokens"] {
  let obj: unknown;
  try {
    obj = JSON.parse(stdout);
  } catch {
    return null;
  }
  const r = Output.safeParse(obj);
  if (!r.success) return null;
  return { input: r.data.usage.input_tokens, output: r.data.usage.output_tokens };
}

export async function sendPrompt(
  opts: { trial: Trial; prompt: string; limit_s: number; claude?: string },
  run: Run,
): Promise<PromptResult> {
  const { trial, prompt, limit_s } = opts;
  const claude = opts.claude ?? "claude";
  if (typeof limit_s !== "number" || !Number.isInteger(limit_s) || limit_s <= 0) {
    throw new Error("bad limit");
  }
  if (typeof prompt !== "string" || prompt === "") throw new Error("empty prompt");
  const res = await run(
    ["env", `HOME=${trial.home}`, claude, "-p", prompt, "--output-format", "json"],
    {
      cwd: trial.work,
      timeout_s: limit_s,
    },
  );
  const dir = join(trial.work, ".fixture-logs");
  mkdirSync(dir, { recursive: true });
  const log_path = join(dir, "prompt.log");
  writeFileSync(
    log_path,
    `$ env HOME=${trial.home} ${claude} -p\n${res.stdout}\n${res.stderr}\n[exit ${res.exit}]\n`,
  );
  return {
    exit: res.exit,
    seconds: res.seconds,
    timed_out: res.timed_out ?? false,
    log_path,
    tokens: parseTokens(res.stdout),
  };
}
