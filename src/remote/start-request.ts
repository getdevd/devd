import { z } from "zod";
import { EngineerRuntime, ExtraTools, ModelName } from "../core/config.ts";
import { VerifierCheckout } from "../sessions/verifier-checkout.ts";

/** The request a machine's worker takes: everything the start needs, card text included. */
/** The machine needs a worker checks: what to run, and whether devd may install the need. */
const MachineNeeds = z.array(
  z.strictObject({
    name: z.string().min(1),
    check: z.string().min(1),
    install: z.string().min(1),
    sudo: z.boolean(),
  }),
);

/** The request of `devd worker needs-check`: the checks run apart from any start. */
export const NeedsCheckRequest = z.strictObject({ machine_needs: MachineNeeds });
export type NeedsCheckRequest = z.infer<typeof NeedsCheckRequest>;

export const StartRequest = z.strictObject({
  attempt: z.uuid(),
  card: z.string().min(1),
  project: z.string().min(1),
  existing_worktree: z.string().min(1).optional(),
  repo_key: z.string().min(1).optional(),
  repo_path: z.string().min(1),
  /** Every repo of a card of several repositories, the primary first, at this machine's paths. */
  repos: z
    .array(z.strictObject({ key: z.string().min(1), path: z.string().min(1) }))
    .min(2)
    .optional(),
  prompt: z.string().min(1).optional(),
  /** Tools HQ added to the Engineer's own; HQ checked them against its config. */
  extra_tools: ExtraTools.optional(),
  /** The model HQ chose for the Engineer. */
  model: ModelName.optional(),
  /** Omitted for Claude so an older worker can still read its start request. */
  verifier: z.literal(true).optional(),
  /** The landed commits a verifier checks out on the worker; set only with `verifier`. */
  verifier_checkout: VerifierCheckout.optional(),
  tester: z.literal(true).optional(),
  /** Legacy request field. Staging settings come from the worker's project config. */
  verifier_staging: z.literal(true).optional(),
  /**
   * The runner and billing provider HQ chose. Omitted for a Claude start on the built-in
   * provider, so that request keeps its shape. A worker on another devd version never gets one:
   * placement requires the worker's version to equal HQ's, and the schema is strict.
   */
  launch: z.strictObject({ runner: EngineerRuntime, provider: z.string().min(1) }).optional(),
  brief: z.string(),
  /** The machine needs that apply to this machine; the worker checks each one at start. */
  machine_needs: MachineNeeds.optional(),
  card_text: z.strictObject({
    connection: z.string(),
    title: z.string(),
    description: z.string(),
  }),
});
export type StartRequest = z.infer<typeof StartRequest>;

/**
 * What a machine's worker needs to know a session that moved there by `devd session rehome`:
 * the row and the worktree, nothing to start. The worktree and the transcript are copied already.
 */
export const AdoptRequest = z.strictObject({
  session_id: z.uuid(),
  name: z.string().min(1),
  card: z.string().min(1),
  project: z.string().min(1),
  repo_key: z.string().min(1).optional(),
  handle: z.string().min(1),
  /** The card worktree on this machine. */
  cwd: z.string().min(1),
  /** The main checkout the worktree belongs to, on this machine. */
  clone_root: z.string().min(1).optional(),
  extra_tools: ExtraTools.optional(),
  model: ModelName.optional(),
  verifier: z.literal(true).optional(),
  tester: z.literal(true).optional(),
  started_at: z.number().int().nonnegative(),
});
export type AdoptRequest = z.infer<typeof AdoptRequest>;
