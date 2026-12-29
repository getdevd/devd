import { clearAlarm, sendAlarm } from "../core/alarm.ts";
import type { Clock } from "../core/clock.ts";
import type { SessionRow, Store } from "../core/store.ts";
import { markerLive, processAlive } from "../verify/marker.ts";
import { refOf } from "./ref.ts";
import type { SessionRunner } from "./runner.ts";
import { describeSessionError } from "./runner.ts";
import { HQ } from "./spawn.ts";

/** Seconds with no transcript write after which an Engineer with no verify is reported. */
const STALL_AFTER_S = 300;

/**
 * The seconds the session has shown no activity (null: it has no transcript yet), or the
 * warning line when the runner cannot tell.
 */
export async function readIdle(
  runner: SessionRunner,
  row: SessionRow,
  capIdle: (row: SessionRow, idle: number | null) => number | null = (_row, idle) => idle,
): Promise<
  | { readonly ok: true; readonly idle: number | null }
  | { readonly ok: false; readonly warning: string }
> {
  const res = await runner.idle(refOf(row));
  if (!res.ok) return { ok: false, warning: `${row.name}: ${describeSessionError(res.error)}` };
  return { ok: true, idle: capIdle(row, res.value) };
}

type Deps = {
  readonly store: Store;
  readonly runner: SessionRunner;
  readonly clock: Clock;
  readonly lockDir: string;
  /** True for a session that waits for its provider's usage limit to reset; the rule leaves it alone. */
  readonly quiet?: ((row: SessionRow) => boolean) | undefined;
  /** Cuts the idle seconds of a session to the time since the hold of its provider ended. */
  readonly capIdle?: ((row: SessionRow, idle: number | null) => number | null) | undefined;
};

/** Who is told of a stall: the TL, or the owner when the project is null. */
const stalledTo = (row: { project: string | null }): string =>
  row.project !== null ? `tl:${row.project}` : "owner";

/**
 * True for an Engineer of a card on this machine whose provider's limit does not hold it. A
 * verifier has the same role but never starts `devd verify`, and one live check can be silent for
 * more than 5 minutes, so it is not watched here.
 */
const watchedRow = (row: SessionRow, deps: Deps): boolean =>
  row.role === "engineer" &&
  row.verifier !== true &&
  row.card_id !== null &&
  row.machine === HQ &&
  deps.quiet?.(row) !== true;

/**
 * Tells the TL (the owner when the project is null) about each Engineer on this machine that
 * has shown no activity for 5 minutes while no live `devd verify` marker exists for its card.
 * The alarm of a session is one state, `stalled`: it is sent once, and ends when the session
 * shows activity, so a new stall is told again. Returns the warnings.
 */
export async function tellStalledVerifies(
  deps: Deps,
  isAlive: (pid: number) => boolean = processAlive,
): Promise<string[]> {
  const warnings: string[] = [];
  for (const row of deps.store.runningSessions()) {
    if (!watchedRow(row, deps)) continue;
    if (row.card_id === null) continue;
    const res = await readIdle(deps.runner, row, deps.capIdle);
    if (!res.ok) {
      warnings.push(res.warning);
      continue;
    }
    const idle = res.idle;
    if (idle === null) continue;
    if (idle < STALL_AFTER_S) {
      clearAlarm(deps.store, "verify-stalled", row.session_id);
      continue;
    }
    if (markerLive(deps.lockDir, row.card_id, isAlive)) continue;
    const text = `session ${row.name} has shown no activity for ${Math.floor(idle / 60)} minutes and no devd verify is running for card ${row.card_id}; it may be waiting on a verify that died. Check it with devd sessions; end it with devd stop ${row.name}.`;
    sendAlarm(
      deps.store,
      { kind: "verify-stalled", subject: row.session_id, state: "stalled" },
      {
        kind: row.project !== null ? "verify-stalled-lead" : "verify-stalled-em",
        type: "message",
        from: "poll",
        to: stalledTo(row),
        text,
      },
    );
  }
  return warnings;
}
