import { z } from "zod";
import { type RunDeps, run } from "../../core/run.ts";
import { CREDENTIAL_VARIABLES } from "../runner.ts";
import type { ClaudePlan } from "../standalone-slots.ts";

const AuthPlanFields = z.looseObject({
  subscriptionType: z.string().optional(),
  planTier: z.string().optional(),
});

/** The longest `claude auth status` may take before the plan read counts as failed. */
const PLAN_READ_MS = 30_000;

/**
 * The plan in the text that `claude auth status --json` prints. A `planTier` that contains
 * `max_20x` or `max_5x` names the plan; a `subscriptionType` of `pro` is `pro`. Anything else,
 * and text that is not JSON, is `unknown`.
 */
export function parsePlan(text: string): ClaudePlan {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return "unknown";
  }
  const fields = AuthPlanFields.safeParse(json);
  if (!fields.success) return "unknown";
  const tier = fields.data.planTier ?? "";
  if (tier.includes("max_20x")) return "max_20x";
  if (tier.includes("max_5x")) return "max_5x";
  return fields.data.subscriptionType === "pro" ? "pro" : "unknown";
}

/**
 * Reads the plan from `claude auth status --json`. Null when the call did not run to an exit 0:
 * a failed read says nothing about the plan. The call gets no credential variable, as in
 * `claudeLoggedIn`.
 */
export async function readPlan(
  env: Readonly<Record<string, string | undefined>>,
  deps: Pick<RunDeps, "clock" | "logger" | "runOverride">,
): Promise<ClaudePlan | null> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) clean[k] = v;
  for (const name of CREDENTIAL_VARIABLES) delete clean[name];
  const res = await run(
    {
      cmd: "claude",
      args: ["auth", "status", "--json"],
      purpose: "plan: claude auth status",
      timeoutMs: PLAN_READ_MS,
      env: clean,
    },
    deps,
  );
  if (!res.ok || res.value.timedOut || res.value.exitCode !== 0) return null;
  return parsePlan(res.value.stdout);
}
