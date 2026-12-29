import type { Store } from "../core/store.ts";
import { callerOf } from "../messages/address.ts";
import type { Override } from "../sessions/admit.ts";

/** Authenticate an explicit per-command decision; an Engineer cannot grant itself one. */
export function decisionOf(
  flags: { readonly override?: boolean | undefined; readonly reason?: string | undefined },
  env: Readonly<Record<string, string | undefined>>,
  store: Store,
): Override | string | undefined {
  if (flags.override !== true)
    return flags.reason === undefined ? undefined : "--reason needs --override";
  if (!flags.reason?.trim()) return "--override needs --reason";
  const caller = callerOf(env, store);
  if (!caller.ok) return caller.error;
  const actor = caller.value.from;
  if (store.getSession(actor)?.role === "engineer")
    return "an Engineer cannot override its admission guard";
  return { actor: actor === "owner" ? "cli" : actor, reason: flags.reason.trim() };
}
