import { apiKeyEnvOf, type Config } from "../core/config.ts";
import { unsetKeysFold } from "../core/folds/unset-keys.ts";
import type { Store } from "../core/store.ts";
import { trackerKey } from "../trackers/key.ts";

type Ctx = {
  readonly store: Store;
  readonly config: Config;
  readonly env: Readonly<Record<string, string | undefined>>;
};

/** The connections with an open unset-key episode. */
function openUnsetKeys(ctx: Pick<Ctx, "store">): Set<string> {
  return ctx.store.fold(unsetKeysFold);
}

/**
 * True when the connection's unset key was already reported and no pass has seen the
 * key set, or the connection gone from the config, since. One report per episode survives a
 * restart because it is read from the store.
 */
export function unsetKeyReported(
  ctx: Pick<Ctx, "store">,
  connection: string,
  open: ReadonlySet<string> = openUnsetKeys(ctx),
) {
  return open.has(connection);
}

/**
 * Ends the unset-key episode of each connection that left the config or whose key variable
 * is now set, so a later unset reports again. Writes one `tick.key-clear` per ended episode.
 * Returns the connections still open, for the rest of the same pass.
 */
export function settleUnsetKeys(ctx: Ctx): Set<string> {
  const open = openUnsetKeys(ctx);
  for (const name of [...open]) {
    const configured = ctx.config.connections?.[name];
    const keyName = apiKeyEnvOf(configured);
    const read =
      keyName === null ? null : trackerKey(ctx.config, keyName, { kind: "env", env: ctx.env });
    // A worker has no key: it is still unset there.
    const stillUnset = read !== null && (!read.ok || read.value.value === null);
    if (stillUnset) continue;
    ctx.store.appendEvent("tick.key-clear", { connection: name });
    open.delete(name);
  }
  return open;
}
