import type { MessageKind } from "../core/message-kinds.ts";
import { recordError, type TickCtx } from "./pass.ts";

/** Tells the EM; true when the tell was delivered. A failure is a `record` error. */
export async function tellEm(
  ctx: TickCtx,
  project: string,
  card: string,
  line: string,
  kind: MessageKind,
): Promise<boolean> {
  try {
    const res = await ctx.tell(["tell", "em", line], undefined, undefined, kind);
    if (res.exitCode === 0) return true;
    const out = (res.stderr || res.stdout).trim();
    recordError(ctx, project, card, "record", `tell em failed (exit ${res.exitCode}): ${out}`);
  } catch (e) {
    recordError(ctx, project, card, "record", e);
  }
  return false;
}
