import type { Config } from "../core/config.ts";
import type { Store } from "../core/store.ts";
import {
  type Alive,
  attachChild,
  claimPeriod,
  pendingPeriods,
  releaseClaim,
  selfProc,
  startOf,
} from "./retro-solve-claim.ts";

/** Starts `devd retro solve --once` outside this process with `env`; the child's id. */
export type StartChild = (env: Readonly<Record<string, string>>) => { readonly pid: number | null };

export const SOLVE_PERIOD_ENV = "DEVD_RETRO_SOLVE_PERIOD";
export const SOLVE_TOKEN_ENV = "DEVD_RETRO_SOLVE_TOKEN";

/**
 * Starts the slow loop for each queued period that has no live owner. The poll first claims the
 * period with a durable owner token, so a second poll, a direct command and a late child all
 * meet the same admission; then it starts the child. A start that fails releases the claim. It
 * makes no model call and no tracker call itself. Returns the periods it started.
 */
export function startSolveChildren(deps: {
  readonly store: Store;
  readonly config: Config;
  readonly alive: Alive;
  readonly start: StartChild;
  readonly warn: (line: string) => void;
}): string[] {
  if (deps.config.retro?.enabled !== true) return [];
  const started: string[] = [];
  for (const period of pendingPeriods(deps.store)) {
    const claim = claimPeriod(deps.store, period, selfProc(), deps.alive);
    if (!claim.ok) continue;
    try {
      const child = deps.start({
        [SOLVE_PERIOD_ENV]: period,
        [SOLVE_TOKEN_ENV]: claim.token,
      });
      // A unit has no pid here; the child attaches its own process when it starts.
      if (child.pid !== null)
        attachChild(deps.store, period, claim.token, {
          pid: child.pid,
          started: startOf(child.pid),
        });
      started.push(period);
    } catch (e) {
      releaseClaim(deps.store, period, claim.token, "the child did not start");
      deps.warn(
        `retro solve: ${period} not started: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  return started;
}
