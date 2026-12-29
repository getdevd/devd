import { err } from "../core/result.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { WAIT_UNTIL_VAR } from "./hq-ahead.ts";
import { type HqCall, hqCallOf, hqStore } from "./hq-call.ts";
import { HQ_OPS } from "./hq-ops.ts";

const USAGE = `usage: devd hq-forward appendEvent <json>

Sends one event to HQ from a session on a worker. Internal: a devd process that met a newer
HQ runs it with the updated binary, for each event HQ refused.
`;

/** `devd hq-forward appendEvent <json>`: exit 0 only when HQ recorded the event. */
export async function hqForwardCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const [op, text, ...extra] = args;
  if (op !== "appendEvent" || text === undefined || extra.length > 0) {
    deps.err(USAGE);
    return EXIT_USAGE;
  }
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    deps.err(`devd hq-forward: the input is not JSON\n${USAGE}`);
    return EXIT_USAGE;
  }
  const unbounded = hqCallOf(deps);
  if (unbounded === null) {
    deps.err("devd hq-forward: no HQ call here (no hq block or no session)\n");
    return EXIT_USAGE;
  }
  const call = byDeadline(unbounded, deps);
  const res = await hqStore(call, deps.clock, HQ_OPS, "appendEvent", input);
  if (res.ok) return EXIT_OK;
  deps.err(`devd hq-forward: ${res.error.message}\n`);
  return EXIT_FAIL;
}

/**
 * Each HQ call ends by the deadline the waiting process gave, so no ssh child of this
 * process outlives it; after the deadline no call starts. Without a deadline, calls are as given.
 */
function byDeadline(call: HqCall, deps: CliDeps): HqCall {
  const text = deps.env[WAIT_UNTIL_VAR] ?? "";
  if (!/^\d{1,15}$/.test(text)) return call;
  const deadline = Number(text);
  return async (args, opts) => {
    const left = deadline - deps.clock.now();
    if (left <= 0) return err({ kind: "timeout", timeoutMs: 0 });
    return call(args, { ...opts, timeoutMs: Math.min(opts.timeoutMs, left) });
  };
}
