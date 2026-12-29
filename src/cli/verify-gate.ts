import { HQ_MACHINE } from "../core/config.ts";
import type { CardId } from "../core/ids.ts";
import type { Store } from "../core/store.ts";
import { JOB_DEFERRED_EVENT, resourceGate } from "../machines/resource-gate.ts";
import { type CliDeps, EXIT_HOST_LOADED } from "./deps.ts";
import { projectCallerId } from "./session-project.ts";

/** How often a waiting `devd verify` reads the gate again. */
const GATE_POLL_MS = 30_000;
/**
 * How long a `devd verify` waits for the gate before it gives the session the retry code. It is
 * below the 5 minutes that a caller's own time limit usually allows, so the command ends with
 * a message and not by a kill.
 */
export const GATE_LIMIT_MS = 4 * 60_000;

/**
 * The resource gate of a `devd verify` run: waits inside the command, reading the gate every
 * 30 seconds, and returns null when the gate is `ok`. When the gate holds the run, it prints one
 * `waiting:` line at once that names the reason. After 4 minutes it stores one
 * `job.deferred` event that names the session, prints the `deferred:` line and returns the
 * retry code; the tick then sends that session one message when the machine is free. No
 * session asks its parent.
 */
export async function waitForGate(
  deps: Pick<CliDeps, "env" | "clock" | "err">,
  store: Store,
  card: CardId,
): Promise<number | null> {
  const session = projectCallerId(deps.env);
  const machine = (session === undefined ? null : store.getSession(session)?.machine) ?? HQ_MACHINE;
  for (let waited = 0; ; waited += GATE_POLL_MS) {
    const gate = resourceGate(store, machine, "verify");
    if (gate.result === "ok") return null;
    if (waited === 0)
      deps.err(
        `waiting: ${gate.reason} on ${machine} is over the limit; devd verify retries every ${GATE_POLL_MS / 1000} s for up to ${GATE_LIMIT_MS / 60_000} min\n`,
      );
    if (waited >= GATE_LIMIT_MS) {
      store.appendEvent(JOB_DEFERRED_EVENT, {
        key: `verify:${card}`,
        job: "verify",
        card,
        machine,
        reason: gate.reason,
        session: session ?? null,
      });
      deps.err(
        `deferred: ${gate.reason} on ${machine}; end your turn; devd tells you when the machine is free\n`,
      );
      return EXIT_HOST_LOADED;
    }
    await deps.clock.sleep(GATE_POLL_MS);
  }
}
