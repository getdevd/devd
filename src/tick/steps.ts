import type { Store } from "../core/store.ts";
import { messageOf } from "./pass.ts";

/** One step of a tick pass: a name for the event, and the work. */
export type Step = { readonly name: string; readonly run: () => Promise<void> | void };

/**
 * Runs each step in its own guard. A step that throws is stored once as a
 * `tick.step-failed` event with the step name and the error, and the next step runs.
 * When every step threw, the pass fails: `ctx.failed` is set, and the result is true.
 */
export async function runSteps(
  ctx: { readonly store: Pick<Store, "appendEvent">; failed?: boolean },
  steps: readonly Step[],
): Promise<boolean> {
  let failed = 0;
  for (const step of steps) {
    try {
      await step.run();
    } catch (e) {
      failed++;
      try {
        ctx.store.appendEvent("tick.step-failed", { step: step.name, error: messageOf(e) });
      } catch {
        // A note that cannot be stored never stops the next step.
      }
    }
  }
  const all = steps.length > 0 && failed === steps.length;
  if (all) ctx.failed = true;
  return all;
}
