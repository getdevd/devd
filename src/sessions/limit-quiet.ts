import type { Clock } from "../core/clock.ts";
import { activeHold, type HeldTool, isHeldTool } from "../core/provider-hold.ts";
import type { SessionRow, Store } from "../core/store.ts";
import { usesCodexSession } from "./ref.ts";

/** What `leftForLimit` reads: the store, the clock and whether this install has workers. */
export type LimitQuietDeps = {
  readonly store: Pick<Store, "appendEvent" | "eachEventNewestFirst">;
  readonly clock: Pick<Clock, "now">;
  /** The config; with `hq` set, the install has workers and no session is left alone. */
  readonly config?: { readonly hq?: unknown } | undefined;
  /** False on a worker: HQ owns every rule. */
  readonly recoverSessions?: boolean | undefined;
};

/** The held tool of a row: the tool its conversation runs on, or null for one that is never held. */
export function heldToolOf(row: SessionRow): HeldTool | null {
  const tool = usesCodexSession(row) ? "codex" : "claude";
  return isHeldTool(tool) ? tool : null;
}

/** The id and time of the newest event of `kind` for `tool`; id 0 when there is none. */
function newestOf(
  store: LimitQuietDeps["store"],
  kind: string,
  tool: HeldTool,
): { id: number; at: number } {
  const found = { id: 0, at: 0 };
  store.eachEventNewestFirst(
    kind,
    { tool },
    (e) => {
      found.id = e.id;
      found.at = e.at;
      return false;
    },
    0,
    1,
  );
  return found;
}

const newestId = (store: LimitQuietDeps["store"], kind: string, tool: HeldTool): number =>
  newestOf(store, kind, tool).id;

/**
 * The idle seconds of a session, cut to the time since its provider's last hold ended. A stall
 * check that reads the transcript idle time would otherwise count the whole hold as stall time
 * on the first pass after it. A session of a provider with no ended hold keeps its idle time.
 */
export function idleAfterHold(
  deps: Pick<LimitQuietDeps, "store" | "clock">,
  row: SessionRow,
  idleS: number | null,
): number | null {
  const tool = heldToolOf(row);
  if (idleS === null || tool === null) return idleS;
  const over = newestOf(deps.store, "tick.hold-over", tool);
  if (over.id === 0) return idleS;
  return Math.min(idleS, Math.max(0, (deps.clock.now() - over.at) / 1000));
}

/**
 * True for a running session whose provider is held: from the time a hold of the provider is
 * stored until the step of the tick that handles the end of that hold has run (it stores
 * `tick.hold-over`). A rule that reads the idle or progress clock of the session does nothing
 * while this is true, so no rule acts on the old clocks in the gap after a reset. False on an
 * install with workers.
 */
export function leftForLimit(deps: LimitQuietDeps, row: SessionRow): boolean {
  if (deps.config?.hq !== undefined || deps.recoverSessions === false) return false;
  if (row.state !== "running" || row.status === "gone") return false;
  const tool = heldToolOf(row);
  if (tool === null) return false;
  if (activeHold(deps.store, tool, deps.clock.now()) !== null) return true;
  const held = newestId(deps.store, "provider.held", tool);
  return held > 0 && newestId(deps.store, "tick.hold-over", tool) < held;
}

/** `leftForLimit` for a tick rule, which holds the config and the lifecycle deps. */
export function leftForLimitOf(
  ctx: {
    readonly store: LimitQuietDeps["store"];
    readonly config?: LimitQuietDeps["config"];
    readonly life: Pick<LimitQuietDeps, "clock" | "recoverSessions">;
  },
  row: SessionRow,
): boolean {
  return leftForLimit(
    {
      store: ctx.store,
      clock: ctx.life.clock,
      config: ctx.config,
      recoverSessions: ctx.life.recoverSessions,
    },
    row,
  );
}
