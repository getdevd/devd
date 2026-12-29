import type { Store } from "../../src/core/store.ts";
import { readGroom } from "../../src/tick/groom-state.ts";
import type { GroomUnits, UnitState } from "../../src/tick/groom-unit.ts";

/** A fake of the groom's systemd calls. A launch runs `run` on the unit directory and `settle` waits for it. */
export type FakeUnits = GroomUnits & {
  readonly launches: { unit: string; args: readonly string[]; dir: string }[];
  /** The count `list` reports, besides the units this fake launched and has not settled. */
  base: number;
  /** When set, `list` reports this count (null: the query fails) whatever was launched. */
  fixed?: number | null;
  /** The state `active` reports for a unit; `dead` for one that is not set. */
  readonly states: Map<string, UnitState>;
  /** Runs at each `active` query, before it answers. */
  onActive?: (unit: string) => void;
  settle: () => Promise<void>;
};

const isFake = (u: GroomUnits | undefined): u is FakeUnits => u !== undefined && "settle" in u;

export function fakeUnits(run?: (dir: string) => Promise<void>): FakeUnits {
  const pending: Promise<void>[] = [];
  let ended = 0;
  const units: FakeUnits = {
    platform: "linux",
    launches: [],
    base: 0,
    states: new Map(),
    launch: (req) => {
      const dir = req.args.at(-1) ?? "";
      units.launches.push({ unit: req.unit, args: req.args, dir });
      if (run !== undefined)
        pending.push(
          run(dir).then(() => {
            ended++;
          }),
        );
      return true;
    },
    list: () =>
      units.fixed !== undefined ? units.fixed : units.base + units.launches.length - ended,
    active: (unit) => {
      units.onActive?.(unit);
      return units.states.get(unit) ?? "dead";
    },
    settle: async () => {
      await Promise.all(pending.splice(0));
    },
  };
  return units;
}

/**
 * Runs passes until a pass launches nothing and stores no new groom record: each launched unit
 * is settled between passes, as the units end between the real passes.
 */
async function drive(
  store: Store,
  units: FakeUnits,
  pass: () => Promise<void>,
  until: () => boolean = () => false,
  max = 30,
): Promise<number> {
  for (let i = 1; i <= max; i++) {
    const launched = units.launches.length;
    const records =
      store.eventsOfKind("groom.state").length + store.eventsOfKind("groom.step").length;
    await pass();
    await units.settle();
    if (until()) return i;
    const after =
      store.eventsOfKind("groom.state").length + store.eventsOfKind("groom.step").length;
    if (units.launches.length === launched && after === records) return i;
  }
  throw new Error("the groom did not settle");
}

/**
 * One tick's worth of groom work: passes, with each launched unit ended between two passes. It
 * stops when the groom closes, when a failure is counted, or when a pass does nothing.
 */
export const quiet = (
  ctx: { store: Store; groomUnits?: GroomUnits | undefined },
  pass: () => Promise<void>,
  project = "p",
): Promise<number> => {
  const units = ctx.groomUnits;
  if (!isFake(units)) throw new Error("the ctx has no fake units");
  const failures = readGroom(ctx.store, project)?.failures ?? 0;
  const until = (): boolean => {
    const now = readGroom(ctx.store, project);
    return now?.status === "closed" || (now?.failures ?? 0) > failures;
  };
  return drive(ctx.store, units, pass, until);
};
