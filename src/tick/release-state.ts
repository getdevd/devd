import type { EventRow, Store } from "../core/store.ts";

type Events = Pick<Store, "eventsOfKind">;

/** The window the gate judges, in passes: the `tick.run` events before and after an install. */
export const GATE_PASSES = 100;
/** The rate after must be this many errors per 100 passes above the rate before. */
const GATE_RISE = 30;
/** The rate after must be this many times the rate before. */
const GATE_TIMES = 3;

const text = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** What the gate keeps of one window: its passes, its errors, and errors per 100 passes. */
export type Window = { readonly passes: number; readonly errors: number; readonly rate: number };

/** The window of `errors` tick errors in `passes` passes. */
export const windowOf = (passes: number, errors: number): Window => ({
  passes,
  errors,
  rate: passes === 0 ? 0 : (100 * errors) / passes,
});

/** `reject` when after is at least GATE_RISE above before and at least GATE_TIMES times before. */
export function judge(before: Window, after: Window): "accept" | "reject" {
  return after.rate - before.rate >= GATE_RISE && after.rate >= GATE_TIMES * before.rate
    ? "reject"
    : "accept";
}

/** The gate's own read of the store: every fact comes from `release.installed` and `release.gate`. */
export type GateState = {
  /** Versions that a reject made rejected. */
  readonly rejected: ReadonlySet<string>;
  /** Versions that are the baseline or the newest of an accepted span. */
  readonly accepted: ReadonlySet<string>;
  /** The installs since the last verdict that are not accepted already, oldest first. */
  readonly span: readonly EventRow[];
  /** The store schema each recorded version ran with. */
  readonly schemas: ReadonlyMap<string, number>;
  /** Rejected spans in a row since the last accept. */
  readonly rejects: number;
  /** True after a `paused` verdict and until the next `accept`. */
  readonly paused: boolean;
  /** The id of the newest `paused` verdict; 0 when none. */
  readonly pausedId: number;
  /** The id of the newest `reject` verdict; 0 when none. */
  readonly rejectedAt: number;
  /** True when any install or verdict is recorded. */
  readonly started: boolean;
};

type Fold = {
  rejected: Set<string>;
  accepted: Set<string>;
  schemas: Map<string, number>;
  cut: number;
  rejects: number;
  paused: boolean;
  pausedId: number;
  rejectedAt: number;
};

/** Reads each recorded install: its schema, and the baseline that is accepted from the start. */
function foldInstalls(f: Fold, installed: readonly EventRow[]): void {
  for (const e of installed) {
    const v = text(e.data.version);
    if (v === null) continue;
    if (typeof e.data.schema === "number") f.schemas.set(v, e.data.schema);
    if (e.data.accepted !== true) continue;
    f.accepted.add(v);
    f.cut = Math.max(f.cut, e.id);
  }
}

/** Reads one verdict. Accept and reject end the span; a pause does not. */
function foldGate(f: Fold, e: EventRow): void {
  const verdict = e.data.verdict;
  if (verdict === "paused") {
    f.paused = true;
    f.pausedId = e.id;
    return;
  }
  f.cut = Math.max(f.cut, e.id);
  if (verdict === "accept") {
    const v = text(e.data.version);
    if (v !== null) f.accepted.add(v);
    f.rejects = 0;
    f.paused = false;
  } else if (verdict === "reject") {
    f.rejects++;
    f.rejectedAt = e.id;
    const span = Array.isArray(e.data.span) ? e.data.span : [];
    for (const v of span) if (typeof v === "string") f.rejected.add(v);
  }
}

export function gateState(store: Events): GateState {
  const installed = store.eventsOfKind("release.installed");
  const f: Fold = {
    rejected: new Set(),
    accepted: new Set(),
    schemas: new Map(),
    cut: 0,
    rejects: 0,
    paused: false,
    pausedId: 0,
    rejectedAt: 0,
  };
  foldInstalls(f, installed);
  for (const e of store.eventsOfKind("release.gate")) foldGate(f, e);
  return {
    rejected: f.rejected,
    accepted: f.accepted,
    span: installed.filter((e) => e.id > f.cut && e.data.accepted !== true),
    schemas: f.schemas,
    rejects: f.rejects,
    paused: f.paused,
    pausedId: f.pausedId,
    rejectedAt: f.rejectedAt,
    started: installed.length > 0,
  };
}

/** The versions that a reject made rejected. */
export const rejectedVersions = (store: Events): ReadonlySet<string> => gateState(store).rejected;

/** What a pin-back of the rejected `hq` version to `target` needs. */
export type PinBack =
  | { readonly kind: "none" }
  | { readonly kind: "ok" }
  | {
      readonly kind: "blocked";
      readonly from: string;
      readonly fromSchema: number | null;
      readonly to: string;
      readonly toSchema: number | null;
    };

/**
 * D8: HQ at a rejected version is pinned back only when the recorded schema of that version
 * equals the recorded schema of the target; an older devd refuses a newer store.
 */
export function pinBackOf(state: GateState, hq: string, target: string): PinBack {
  if (!state.rejected.has(hq)) return { kind: "none" };
  const fromSchema = state.schemas.get(hq) ?? null;
  const toSchema = state.schemas.get(target) ?? null;
  if (fromSchema !== null && fromSchema === toSchema) return { kind: "ok" };
  return { kind: "blocked", from: hq, fromSchema, to: target, toSchema };
}
