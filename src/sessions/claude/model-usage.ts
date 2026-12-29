import { z } from "zod";

const ModelUsage = z.record(
  z.string().min(1),
  z.looseObject({
    inputTokens: z.number().optional(),
    outputTokens: z.number().optional(),
  }),
);

/**
 * The model a `claude --print` result names: the key of its `modelUsage` object. A call that
 * used several models (a helper model for a small step) gives the one with the most tokens.
 */
export function modelOfUsage(modelUsage: unknown): string | undefined {
  const parsed = ModelUsage.safeParse(modelUsage);
  if (!parsed.success) return undefined;
  const used = Object.entries(parsed.data).map(([model, u]) => ({
    model,
    tokens: (u.inputTokens ?? 0) + (u.outputTokens ?? 0),
  }));
  return used.sort((a, b) => b.tokens - a.tokens)[0]?.model;
}
