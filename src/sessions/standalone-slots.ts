import { availableParallelism, totalmem } from "node:os";
import type { Clock } from "../core/clock.ts";
import { type Config, standaloneInstall } from "../core/config.ts";
import type { Store } from "../core/store.ts";

/** The event that stores the plan of this machine's Claude login, with the read time. */
export const PLAN_EVENT = "machine.plan";

/** How long a stored plan stays current: the tick reads the plan at most once in this time. */
export const PLAN_READ_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** The verifiers that may run beside the Engineers when the config sets no `hq_verifier_slots`. */
const DEFAULT_VERIFIER_SLOTS = 1;

/** The Engineers a plan carries at once: a starting point, not a measure. */
/** The Claude plans devd tells apart. `unknown` is any other plan, or a field that is missing. */
export type ClaudePlan = "pro" | "max_5x" | "max_20x" | "unknown";

const CLAUDE_PLANS: readonly ClaudePlan[] = ["pro", "max_5x", "max_20x", "unknown"];

const PLAN_SLOTS: Readonly<Record<ClaudePlan, number>> = {
  pro: 1,
  max_5x: 2,
  max_20x: 4,
  unknown: 2,
};

const CORES_PER_ENGINEER = 2;
const GIB_PER_ENGINEER = 6;
const GIB = 1024 ** 3;

/** The two machine values the default reads. */
export type MachineSize = { readonly cores: number; readonly gib: number };

/** The cores and memory of this machine. */
function thisMachine(): MachineSize {
  return { cores: availableParallelism(), gib: totalmem() / GIB };
}

/** The Engineers the machine carries: the smaller of cores / 2 and GiB / 6, rounded down, at least 1. */
function machineSlots(size: MachineSize): number {
  return Math.max(
    1,
    Math.min(Math.floor(size.cores / CORES_PER_ENGINEER), Math.floor(size.gib / GIB_PER_ENGINEER)),
  );
}

/** The default number of Engineers: the smaller of the plan's slots and the machine's slots. */
function defaultSlots(plan: ClaudePlan, size: MachineSize): number {
  return Math.min(PLAN_SLOTS[plan], machineSlots(size));
}

/** The plan of the newest `machine.plan` event; `unknown` when none is stored. */
function storedPlan(store: Pick<Store, "newestEventOfKind">): ClaudePlan {
  const plan = store.newestEventOfKind(PLAN_EVENT)?.data.plan;
  return CLAUDE_PLANS.find((p) => p === plan) ?? "unknown";
}

/**
 * The number of Engineers a standalone install runs at once: `maxEngineers` when the config
 * sets it, else the default of the stored plan and the machine. The one place that computes it.
 */
export function standaloneSlots(
  config: Pick<Config, "maxEngineers">,
  store: Pick<Store, "newestEventOfKind">,
  size: MachineSize = thisMachine(),
): number {
  return config.maxEngineers ?? defaultSlots(storedPlan(store), size);
}

/** The limits a standalone install gives its sessions; undefined on an install with `machines` or `hq`. */
export type StandaloneLimits = {
  /** The Engineers that run at once. */
  readonly slots: number;
  /** The verifiers that run at once, beside the Engineers. */
  readonly verifiers: number;
};

/** The limits of a standalone install, or undefined when the config lists `machines` or `hq`. */
export function standaloneLimits(
  config: Pick<Config, "machines" | "hq" | "maxEngineers" | "hq_verifier_slots">,
  store: Pick<Store, "newestEventOfKind">,
  size?: MachineSize,
): StandaloneLimits | undefined {
  return standaloneInstall(config)
    ? {
        slots: standaloneSlots(config, store, size),
        verifiers: config.hq_verifier_slots ?? DEFAULT_VERIFIER_SLOTS,
      }
    : undefined;
}

/** The default cap of the slot ledger: the Engineer slots plus the verifier slots. */
export const ledgerCapOf = (limits: StandaloneLimits | undefined): number | undefined =>
  limits === undefined ? undefined : limits.slots + limits.verifiers;

/**
 * Reads the plan when the stored one is older than 24 hours, and stores `machine.plan` with the
 * plan and the read time. A failed read stores the plan it keeps (the last one, else `unknown`),
 * so a broken `claude` is not called again before the interval ends. Returns true when it read.
 */
export async function planStep(
  store: Pick<Store, "newestEventOfKind" | "appendEvent">,
  clock: Pick<Clock, "now">,
  read: () => Promise<ClaudePlan | null>,
): Promise<boolean> {
  const last = store.newestEventOfKind(PLAN_EVENT);
  const at = last?.data.read_at;
  if (typeof at === "number" && clock.now() - at < PLAN_READ_INTERVAL_MS) return false;
  const plan = await read();
  store.appendEvent(PLAN_EVENT, {
    plan: plan ?? storedPlan(store),
    read_at: clock.now(),
    ...(plan === null ? { failed: true } : {}),
  });
  return true;
}
