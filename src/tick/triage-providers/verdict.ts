import { z } from "zod";

/** The longest reason a triage answer may give. */
export const REASON_MAX = 200;

/** The answer a triage model gives: its state for the pane and the reason, with no other field. */
export const Verdict = z.strictObject({
  state: z.enum(["working", "asking", "stuck", "unsure"]),
  reason: z.string().max(REASON_MAX),
});
