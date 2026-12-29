import { rmSync } from "node:fs";
import { z } from "zod";
import { devdTemp, pidOwner } from "../../core/devd-temp.ts";
import type { TriageProvider } from "../../core/triage-registry.ts";
import { describeSessionError, type SessionRunner } from "../../sessions/runner.ts";

/** The process limit; the tick bounds the call itself at 30 s. */
const PROCESS_MS = 35_000;

/**
 * The answer schema the runner checks. Its items stay unchecked here, so one bad item cannot
 * reject the whole answer; triage checks each item against its pane.
 */
const Answer = z.strictObject({ verdicts: z.array(z.unknown()) });

let bound: { model: string; runner: Pick<SessionRunner, "once"> } | null = null;

/** Sets the model and the runner the next `claude` calls use; the tick sets them each pass. */
export function bindClaude(model: string, runner: Pick<SessionRunner, "once">): void {
  bound = { model, runner };
}

/** Asks the bound runner's one-shot call, which checks the answer against the schema. */
export const claude: TriageProvider = async (prompt) => {
  if (bound === null) throw new Error("the claude triage provider is not bound to a runner");
  const cwd = devdTemp("triage", pidOwner());
  try {
    const res = await bound.runner.once({
      prompt,
      schema: Answer,
      cwd,
      timeoutMs: PROCESS_MS,
      model: bound.model,
    });
    if (!res.ok) throw new Error(describeSessionError(res.error));
    return JSON.stringify(res.value.value);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
};
