import { z } from "zod";
import { engineerName, storedKey } from "../core/ids.ts";
import { recordError, type TickCtx } from "./pass.ts";
import type { ExitRead } from "./types.ts";

/** Where the exit read of one project carries on: after which session, and which sessions wait. */
type Place = { readonly cursor: string; readonly carry: readonly string[] };

/** What the last pass stored: the place of each project, and the count of passes. */
type Stored = { readonly places: Readonly<Record<string, Place>>; readonly turn: number };

const Data = z.object({
  cursors: z.record(z.string(), z.string()).optional(),
  carry: z.record(z.string(), z.array(z.string())).optional(),
  turn: z.number().optional(),
});

const NOWHERE: Place = { cursor: "", carry: [] };

function stored(store: TickCtx["store"]): Stored {
  const parsed = Data.safeParse(store.newestEventOfKind("tick.exit-cursor")?.data);
  if (!parsed.success) return { places: {}, turn: 0 };
  const { cursors = {}, carry = {}, turn = 0 } = parsed.data;
  const places: Record<string, Place> = {};
  for (const project of new Set([...Object.keys(cursors), ...Object.keys(carry)]))
    places[project] = { cursor: cursors[project] ?? "", carry: carry[project] ?? [] };
  return { places, turn };
}

/** Where the exit read of `project` carries on; a project with nothing stored starts at the first session. */
export function exitCursorOf(store: TickCtx["store"], project: string): Place {
  return stored(store).places[project] ?? NOWHERE;
}

/**
 * The projects in the order of this pass. The first project changes from pass to pass, so
 * the one that goes first does not use the shared exit allowance every time.
 */
export function rotated(store: TickCtx["store"], projects: readonly string[]): string[] {
  if (projects.length < 2) return [...projects];
  const start = stored(store).turn % projects.length;
  return [...projects.slice(start), ...projects.slice(0, start)];
}

/**
 * Where a read leaves its project: at its end, with the sessions of the rows that wait for the
 * next pass carried along, so they are read again first and the rest of the slice is not. A row
 * has the session `eng:<card>` on its machine, as the rules find it.
 */
function placeAfter(ctx: TickCtx, read: ExitRead, waiting: ReadonlySet<string>): Place {
  const sessions = ctx.store.listSessions();
  const carry = read.rows
    .filter((r) => waiting.has(r.card))
    .flatMap((r) => {
      const id = sessions.findLast(
        (s) => s.name === engineerName(storedKey(r.card)) && s.machine === r.machine,
      );
      return id === undefined ? [] : [id.session_id];
    })
    .sort();
  return { cursor: read.next, carry };
}

const same = (a: Place, b: Place): boolean =>
  a.cursor === b.cursor && a.carry.join(",") === b.carry.join(",");

/**
 * Stores the places a pass reached and counts the pass for the project order. With several
 * projects every pass is counted, even when one project did not move or none was scanned, so a
 * slow first project does not keep the first place.
 */
export function saveExitCursors(
  ctx: TickCtx,
  calls: NonNullable<TickCtx["calls"]>,
  rotate: boolean,
): void {
  if (calls.exitReads.size === 0 && !rotate) return;
  try {
    const before = stored(ctx.store);
    const waiting = new Set(calls.deferred);
    const places = { ...before.places };
    for (const [project, read] of calls.exitReads) places[project] = placeAfter(ctx, read, waiting);
    // A project with nothing stored starts at the first session, as an empty place does.
    const moved = Object.keys(places).some(
      (p) => !same(places[p] ?? NOWHERE, before.places[p] ?? NOWHERE),
    );
    if (!moved && !rotate) return;
    const entries = Object.entries(places);
    ctx.store.appendEvent("tick.exit-cursor", {
      cursors: Object.fromEntries(entries.map(([p, v]) => [p, v.cursor])),
      carry: Object.fromEntries(entries.map(([p, v]) => [p, [...v.carry]])),
      turn: before.turn + 1,
    });
  } catch (e) {
    recordError(ctx, "", null, "record", e);
  }
}
