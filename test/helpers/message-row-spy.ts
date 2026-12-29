import { z } from "zod";
import { MessageRow } from "../../src/core/store.ts";

/** Picks out `id` and `type` from an otherwise-untrusted parsed value, without asserting its shape. */
const RowPeek = z.object({ id: z.number().optional(), type: z.string().optional() });

/**
 * Patches the zod validation entry point `MessageRow` runs every parsed row through (not its
 * public `.parse`, which `z.array(MessageRow)` never calls for its elements), so a test can
 * see exactly which raw rows a store method actually validated, in order. Call `restore()`
 * once done; the schema is shared, so a test that forgets to restore can corrupt another.
 */
export function spyMessageRowParses(): {
  rows: () => readonly { readonly id: number | undefined; readonly type: string | undefined }[];
  restore: () => void;
} {
  type Run = typeof MessageRow._zod.run;
  const original: Run = MessageRow._zod.run.bind(MessageRow._zod);
  const seen: { id: number | undefined; type: string | undefined }[] = [];
  const spy: Run = (payload, ctx) => {
    const peek = RowPeek.safeParse(payload.value);
    if (peek.success) seen.push({ id: peek.data.id, type: peek.data.type });
    return original(payload, ctx);
  };
  MessageRow._zod.run = spy;
  return {
    rows: () => seen,
    restore: () => {
      MessageRow._zod.run = original;
    },
  };
}
