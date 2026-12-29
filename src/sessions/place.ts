import type { Clock } from "../core/clock.ts";
import { type Config, HQ_MACHINE } from "../core/config.ts";
import { toolsOf } from "../core/needs.ts";
import { err, ok, type Result } from "../core/result.ts";
import {
  type MachineCheckRow,
  type MachineNeedRow,
  type MachinePowerRow,
  needAppliesTo,
  type SessionRow,
  type Store,
} from "../core/store.ts";
import { versionOfOutput } from "../core/version.ts";
import { unhealthyMachines } from "../machines/health.ts";
import { diskFullMachines, loadOver } from "../machines/resource-gate.ts";
import { hostsOfCriteria, namedHostCriteria, type Records } from "../pmv/pmv.ts";
import type { Transport } from "../remote/transport.ts";
import { mainCheckout } from "./worktree.ts";

/** The most Engineer sessions HQ runs at once when the config lists no machines. */
const HQ_ENGINEERS_WITHOUT_MACHINES = 4;

/** How long a machine has to answer `devd --version` before this spawn skips it. */
const PROBE_TIMEOUT_MS = 5000;

/** The tiers in the order a placement tries them. */
const TIER_ORDER: readonly ("regular" | "overflow")[] = ["regular", "overflow"];

/** How long a failed clone setup keeps a machine out of placement for the project. */
const CLONE_FAILURE_WINDOW_MS = 60 * 60 * 1000;

/** The event that records a failed clone setup of a project on a machine. */
export const CLONE_FAILED_EVENT = "spawn.clone-failed";

/** The event that records a successful clone setup that ended an exclusion. */
export const CLONE_READY_EVENT = "spawn.clone-ready";

/**
 * The clone errors that hold machines out of placement for `project`, by machine. A machine is
 * held while its newest clone event for the project is a failure from the last 60 minutes.
 */
export function cloneFailuresOf(
  store: Pick<Store, "eventsOfKind">,
  project: string,
  now: number,
): ReadonlyMap<string, string> {
  const newest = new Map<string, { at: number; failed: boolean; error: string }>();
  const since = now - CLONE_FAILURE_WINDOW_MS;
  for (const e of store.eventsOfKind({ since }, CLONE_FAILED_EVENT, CLONE_READY_EVENT)) {
    const { machine, project: p, error } = e.data;
    if (typeof machine !== "string" || p !== project) continue;
    newest.set(machine, {
      at: e.at,
      failed: e.kind === CLONE_FAILED_EVENT,
      error: typeof error === "string" ? error : "",
    });
  }
  return new Map(
    [...newest].filter(([, v]) => v.failed && v.at > since).map(([m, v]) => [m, v.error]),
  );
}

/** One machine's 1-minute load and its core count. */
export type MachineLoad = { readonly load1: number; readonly cores: number };

/** A machine skipped for load, with the reading that skipped it. */
type LoadSkip = { readonly machine: string; readonly load1: number; readonly cores: number };

export type Placement = {
  readonly machine: string;
  readonly repoPath: string | null;
  /** The machines skipped for load: present only when there is one. */
  readonly skippedForLoad?: readonly LoadSkip[];
};

function isLoaded(load: MachineLoad | undefined): boolean {
  return load !== undefined && loadOver(load);
}

function loadText(alias: string, load: MachineLoad): string {
  return `${alias}: load ${Number(load.load1.toFixed(2))} above ${load.cores} cores`;
}

type Machines = NonNullable<Config["machines"]>;

/**
 * Whether the config lets an Engineer run on this machine. An explicit `engineers` value wins.
 * Unset, `hq` takes Engineers only when it is the one machine listed in `machines`.
 */
export function takesEngineers(
  alias: string,
  machine: Machines[string],
  machines?: Machines,
): boolean {
  if (machine.engineers !== undefined) return machine.engineers;
  if (alias !== HQ_MACHINE) return true;
  return machines !== undefined && Object.keys(machines).every((name) => name === HQ_MACHINE);
}

/**
 * Like `takesEngineers`, but `hq` also takes a verifier the tick placed there on purpose
 * (`verifierOnHq`): the `engineers` flag of `hq` does not apply to it.
 */
function takesSession(
  alias: string,
  machine: Machines[string],
  machines: Machines,
  verifierOnHq: boolean | undefined,
): boolean {
  return (
    (verifierOnHq === true && alias === HQ_MACHINE) || takesEngineers(alias, machine, machines)
  );
}

/** What a card asks of its machine: the hosts its criteria name and the machine needs it names. */
export type CardFit = {
  /** The `host:` values of the card's criteria, lower case, without `local`. */
  readonly hosts: readonly string[];
  /** The machine needs the card names on its `tools:` line. */
  readonly needs: readonly MachineNeedRow[];
  /** The stored result of each machine's check. A machine with no row is treated as lacking. */
  readonly checks: readonly MachineCheckRow[];
};

/** The start of the error of a placement that no machine can ever satisfy as configured. */
export const NO_FIT = "no machine fits the card";

/** The fit a card text asks for, read against the stored needs and checks. */
export function fitOf(
  text: string,
  records: Records,
  store: Pick<Store, "listMachineNeeds" | "machineChecks">,
): CardFit {
  const named = new Set(toolsOf(text));
  return {
    hosts: hostsOfCriteria(records, namedHostCriteria(records)),
    needs: store.listMachineNeeds().filter((n) => named.has(n.name)),
    checks: store.machineChecks(),
  };
}

/**
 * Why the machine `alias` cannot take the card, or null when it can. A machine reaches a host
 * when it is that host, or the host is `hq`; it lacks a need that applies to it unless its last
 * check found the need.
 */
function misfit(alias: string, fit: CardFit | undefined): string | null {
  if (fit === undefined) return null;
  const host = fit.hosts.find((h) => h !== HQ_MACHINE && h !== alias.toLowerCase());
  if (host !== undefined) return `${alias}: cannot reach host ${host}`;
  const lacks = fit.needs
    .filter(
      (n) =>
        needAppliesTo(n, alias) &&
        !fit.checks.some((c) => c.machine === alias && c.name === n.name && c.has),
    )
    .map((n) => n.name);
  return lacks.length > 0 ? `${alias}: lacks ${lacks.join(", ")}` : null;
}

/** The fit with each need that has no stored result for a machine of `aliases` taken as met there. */
function assumeUnchecked(fit: CardFit, aliases: readonly string[]): CardFit {
  const unchecked = aliases.flatMap((machine) =>
    fit.needs
      .filter((n) => !fit.checks.some((c) => c.machine === machine && c.name === n.name))
      .map((n) => ({ machine, name: n.name, has: true, checked_at: 0 })),
  );
  return { ...fit, checks: [...fit.checks, ...unchecked] };
}

/** The listed machines that cannot take the card, or the error when none can. */
function fitCheck(
  machines: Machines,
  input: {
    readonly fit?: CardFit | undefined;
    readonly excludeHq?: boolean;
    readonly verifierOnHq?: boolean | undefined;
  },
): { readonly error: string | null; readonly misfits: ReadonlySet<string> } {
  const checked = Object.entries(machines)
    .filter(([alias, m]) => takesSession(alias, m, machines, input.verifierOnHq))
    .filter(([alias]) => !(input.excludeHq === true && alias === HQ_MACHINE))
    .map(([alias]) => ({ alias, why: misfit(alias, input.fit) }));
  const bad = checked.filter((r) => r.why !== null);
  return {
    error:
      bad.length > 0 && bad.length === checked.length
        ? `${NO_FIT} [${bad.map((r) => r.why).join("; ")}]`
        : null,
    misfits: new Set(bad.map((r) => r.alias)),
  };
}

/** The workers whose last disk reading is under the critical free-space line. */
export function diskFullOf(store: Store, machines: Config["machines"]): ReadonlySet<string> {
  return diskFullMachines(store, Object.keys(machines ?? {}));
}

/** The workers whose health is not `ok`, with the state and reason of each. */
export function unhealthyOf(
  store: Pick<Store, "eventWhere">,
  machines: Config["machines"],
): ReadonlyMap<string, string> {
  return unhealthyMachines(store, Object.keys(machines ?? {}));
}

/** The placement when no machines are listed: HQ, up to its own Engineer limit. */
function hqOnly(
  engineers: readonly SessionRow[],
  skipCap: boolean,
  limit: number,
): Result<Placement, string> {
  const here = engineers.filter((r) => r.machine === HQ_MACHINE);
  if (skipCap) return ok({ machine: HQ_MACHINE, repoPath: null });
  return here.length >= limit
    ? err(
        `${here.length} Engineer sessions already run on ${HQ_MACHINE} (${here.map((r) => r.name).join(", ")}); the limit is ${limit}`,
      )
    : ok({ machine: HQ_MACHINE, repoPath: null });
}

/** True when the HQ Engineer limit does not apply: a placed start, or a verifier of a standalone install. */
function skipsHqCap(input: {
  readonly skipHqCap?: boolean;
  readonly standaloneSlots?: number | undefined;
  readonly verifierOnHq?: boolean | undefined;
}): boolean {
  return (
    input.skipHqCap === true || (input.standaloneSlots !== undefined && input.verifierOnHq === true)
  );
}

/** The machine of the Engineer that started last: where the previous placement went. */
function newestMachine(engineers: readonly SessionRow[]): string | undefined {
  return engineers.reduce<SessionRow | undefined>(
    (last, r) => (last === undefined || r.started_at >= last.started_at ? r : last),
    undefined,
  )?.machine;
}

/**
 * The candidate with the fewest running Engineers. A tie goes to a machine other than the one
 * the previous placement chose, then to list order. A machine at its slot limit is no candidate.
 */
function spread(pool: readonly Candidate[], last: string | undefined): Candidate | undefined {
  const fewest = Math.min(...pool.map((c) => c.running));
  const tied = pool.filter((c) => c.running === fewest);
  return tied.find((c) => c.alias !== last) ?? tied[0];
}

/** True for a verifier row on HQ: `hq_verifier_slots` limits it, not the Engineer slots or cap. */
export function isHqVerifier(row: Pick<SessionRow, "verifier" | "machine">): boolean {
  return row.verifier === true && row.machine === HQ_MACHINE;
}

/** The clone an Engineer row works in. */
function cloneOf(row: SessionRow): string {
  if (row.clone_root !== undefined) return row.clone_root;
  const root = mainCheckout(row.cwd);
  return root.ok ? root.value : row.cwd;
}

type Candidate = {
  alias: string;
  repoPath: string | null;
  /** The Engineers that run on the machine now. */
  running: number;
  /** True when the machine is marked `overflow`: used only when no other machine can take it. */
  overflow?: boolean;
};

/** A machine entry, with the home directory of its ssh user when the spawn has read it. */
export type SlotMachine = Machines[string] & { readonly home?: string | undefined };

/** The home of the ssh user: the one read from the worker, else the usual one for that user. */
function slotHome(machine: SlotMachine): string | null {
  if (machine.home !== undefined) return machine.home;
  const user = machine.ssh?.user;
  if (user === undefined) return null;
  return user === "root" ? "/root" : `/home/${user}`;
}

/**
 * The clone each slot of the machine owns for the repo `key`, by slot number: the listed clones
 * first, then, for each slot beyond them, a path that devd creates on demand. A machine with no
 * known home has only its listed clones.
 */
export function slotClones(machine: SlotMachine, key: string): readonly string[] {
  const listed = machine.repos?.[key] ?? [];
  const home = slotHome(machine);
  if (home === null) return listed;
  return Array.from(
    { length: Math.max(machine.slots, listed.length) },
    (_, i) => listed[i] ?? `${home}/devd-repos/slot-${i}/${key}`,
  );
}

/** True when the clone at `path` is one that devd makes for a slot, not one the config lists. */
export function isSlotClone(machine: SlotMachine, key: string, path: string): boolean {
  return !(machine.repos?.[key] ?? []).includes(path) && slotClones(machine, key).includes(path);
}

/** The slot a running Engineer holds: where its clone sits among the clones of its own repo. */
function slotOf(machine: SlotMachine, row: SessionRow, project: string): number {
  return slotClones(machine, row.repo_key ?? row.project ?? project).indexOf(cloneOf(row));
}

/** The slot and clone a machine offers for the project, or null when it has none free. */
function candidateOn(
  alias: string,
  machine: SlotMachine,
  project: string,
  engineers: readonly SessionRow[],
  verifierOnHq = false,
): Candidate | null {
  const here = engineers.filter((r) => r.machine === alias);
  if (!(verifierOnHq && alias === HQ_MACHINE) && here.length >= machine.slots) return null;
  if (alias === HQ_MACHINE) return { alias, repoPath: null, running: here.length };
  const clones = slotClones(machine, project);
  // The lowest slot that no running Engineer holds, whatever repo that Engineer works in.
  const held = new Set(here.map((r) => slotOf(machine, r, project)));
  const slot = clones.findIndex((_, i) => !held.has(i));
  const first = clones[slot === -1 ? 0 : slot];
  return first === undefined ? null : { alias, repoPath: first, running: here.length };
}

/** True when the machine is held for a failed clone setup and has no usable clone for the slot. */
function cloneHeld(
  alias: string,
  machine: SlotMachine,
  c: Candidate | null,
  input: Parameters<typeof placeEngineer>[0],
): boolean {
  if (input.cloneFailures?.has(alias) !== true || alias === HQ_MACHINE) return false;
  return c?.repoPath == null || isSlotClone(machine, input.project, c.repoPath);
}

/** The machines that can take the Engineer now, split into tiers, and the one this call picks. */
function pickCandidate(
  machines: Machines,
  engineers: readonly SessionRow[],
  input: Parameters<typeof placeEngineer>[0],
  misfits: ReadonlySet<string>,
): { readonly pick: Candidate | undefined; readonly skipped: readonly LoadSkip[] } {
  const skipped: LoadSkip[] = [];
  const candidates = Object.entries(machines).flatMap(([alias, machine]) => {
    if (
      !input.reachable.has(alias) ||
      !takesSession(alias, machine, machines, input.verifierOnHq) ||
      misfits.has(alias)
    )
      return [];
    if (input.excludeHq === true && alias === HQ_MACHINE) return [];
    if (input.diskFull?.has(alias) === true || input.unhealthy?.has(alias) === true) return [];
    const c = candidateOn(alias, machine, input.project, engineers, input.verifierOnHq === true);
    if (c === null || cloneHeld(alias, machine, c, input)) return [];
    const load = input.loads?.get(alias);
    if (load !== undefined && isLoaded(load)) {
      skipped.push({ machine: alias, ...load });
      return [];
    }
    return [{ ...c, overflow: machine.overflow === true }];
  });
  const last = newestMachine(engineers);
  // Regular machines first; an overflow machine only when no regular one can take it.
  const tiers =
    input.only === "regular" ? [false] : input.only === "overflow" ? [true] : [false, true];
  for (const overflow of tiers) {
    const pool = candidates.filter((c) => c.overflow === overflow);
    const pick =
      pool.find((c) => input.home?.has(c.alias) === true) ??
      (pool.length > 0 ? spread(pool, last) : undefined);
    if (pick !== undefined) return { pick, skipped };
  }
  return { pick: undefined, skipped };
}

/** Why each reachable machine that takes Engineers cannot take this one. */
function refusalNotes(
  machines: Machines,
  engineers: readonly SessionRow[],
  input: Parameters<typeof placeEngineer>[0],
): string[] {
  return Object.entries(machines)
    .filter(
      ([alias, m]) =>
        input.reachable.has(alias) &&
        takesSession(alias, m, machines, input.verifierOnHq) &&
        !(input.excludeHq === true && alias === HQ_MACHINE),
    )
    .map(([alias, m]) => {
      const here = engineers.filter((r) => r.machine === alias);
      const unhealthy = input.unhealthy?.get(alias);
      if (unhealthy !== undefined) return `${alias}: health is ${unhealthy}`;
      if (input.diskFull?.has(alias) === true)
        return `${alias}: disk is below the critical free-space line`;
      if (here.length >= m.slots) return `${alias}: full (${here.map((r) => r.name).join(", ")})`;
      const failure = input.cloneFailures?.get(alias);
      if (
        failure !== undefined &&
        cloneHeld(alias, m, candidateOn(alias, m, input.project, engineers), input)
      )
        return `${alias}: clone setup for ${input.project} failed: ${failure}`;
      const load = input.loads?.get(alias);
      if (load !== undefined && isLoaded(load)) return loadText(alias, load);
      return `${alias}: no configured clone`;
    });
}

/**
 * Picks the machine and clone for a new Engineer. A machine that holds the card's worktrees
 * comes first. Otherwise the fitting machine with the fewest running Engineers is picked, so
 * Engineers spread; a tie goes to a machine other than the previous pick. Pure:
 * `reachable` comes from `reachableMachines`.
 */
export function placeEngineer(input: {
  readonly machines: Config["machines"];
  readonly project: string;
  readonly running: readonly SessionRow[];
  readonly reachable: ReadonlySet<string>;
  /** True: the machine `hq` is never picked. */
  readonly excludeHq?: boolean;
  /** The most Engineer rows on all machines; at this count no machine is offered. */
  readonly maxEngineers?: number | undefined;
  /** True: without machines, the HQ Engineer cap does not apply. */
  readonly skipHqCap?: boolean;
  /** Without machines, the Engineers HQ runs at once: a standalone install's number. Default 4. */
  readonly standaloneSlots?: number | undefined;
  /** The machines that hold the card's worktrees: a reachable one with a free slot comes first. */
  readonly home?: ReadonlySet<string> | undefined;
  /** The hosts and machine needs of the card: a machine that does not fit is never picked. */
  readonly fit?: CardFit | undefined;
  /** The workers whose disk is under the critical line: none of them is picked. */
  readonly diskFull?: ReadonlySet<string> | undefined;
  /** The workers whose health is not `ok`, with the state and reason: none of them is picked. */
  readonly unhealthy?: ReadonlyMap<string, string> | undefined;
  /** True: a verifier the tick placed on `hq`; the `engineers` flag of `hq` is not applied. */
  readonly verifierOnHq?: boolean | undefined;
  /** The load each machine read at placement: a loaded machine gets no new Engineer. */
  readonly loads?: ReadonlyMap<string, MachineLoad> | undefined;
  /** Limits the pick to the machines that are not `overflow`, or to those that are. */
  readonly only?: "regular" | "overflow" | undefined;
  /** The machines held for a failed clone setup of this project, with the error of each. */
  readonly cloneFailures?: ReadonlyMap<string, string> | undefined;
  /** Called with each machine skipped for load, whether or not a machine is then picked. */
  readonly onLoadSkip?: ((skip: LoadSkip) => void) | undefined;
}): Result<Placement, string> {
  const { machines, project, reachable } = input;
  // A gone session holds no slot; every other state (running, idle, blocked) does.
  // A verifier on HQ is limited by `hq_verifier_slots` alone: it holds no Engineer slot or cap place.
  const engineers = input.running.filter(
    (r) => r.role === "engineer" && r.status !== "gone" && !isHqVerifier(r),
  );
  const counted = engineers.length;
  if (
    input.verifierOnHq !== true &&
    input.maxEngineers !== undefined &&
    counted >= input.maxEngineers
  )
    return err(`engineer cap ${input.maxEngineers} reached (${counted} Engineers run)`);
  if (machines === undefined && input.excludeHq === true)
    return err(`no machine other than ${HQ_MACHINE} is listed`);
  const hqLimit = input.standaloneSlots ?? HQ_ENGINEERS_WITHOUT_MACHINES;
  const fits = fitCheck(machines ?? { [HQ_MACHINE]: { slots: hqLimit } }, input);
  if (fits.error !== null) return err(fits.error);
  if (machines === undefined) return hqOnly(engineers, skipsHqCap(input), hqLimit);
  const { misfits } = fits;
  const { pick, skipped } = pickCandidate(machines, engineers, input, misfits);
  for (const skip of skipped) input.onLoadSkip?.(skip);
  if (pick !== undefined)
    return ok({
      machine: pick.alias,
      repoPath: pick.repoPath,
      ...(skipped.length > 0 ? { skippedForLoad: skipped } : {}),
    });
  const down = Object.entries(machines)
    .filter(
      ([alias, m]) => !reachable.has(alias) && takesSession(alias, m, machines, input.verifierOnHq),
    )
    .map(([alias]) => alias);
  const why = refusalNotes(machines, engineers, input);
  return err(
    `no machine has a free slot for ${project}${down.length > 0 ? ` (not reachable: ${down.join(", ")})` : ""}${why.length > 0 ? ` [${why.join("; ")}]` : ""}`,
  );
}

type StartTry =
  | { readonly kind: "none" }
  | { readonly kind: "started"; readonly placement: Placement }
  | { readonly kind: "failed"; readonly alias: string; readonly error: string };

/** Places on one stopped machine of `stopped` that can take the card, and starts it. */
async function startOne(
  input: Parameters<typeof placeEngineerStarting>[0],
  only: "regular" | "overflow",
  stopped: readonly string[],
): Promise<StartTry> {
  // A stopped home machine gets no priority: the start order stays as before.
  // A stopped machine was never checked: its needs are unknown, not lacking, until it starts.
  const second = placeEngineer({
    ...input,
    home: undefined,
    reachable: new Set(stopped),
    fit: input.fit && assumeUnchecked(input.fit, stopped),
    only,
  });
  if (!second.ok) return { kind: "none" };
  const alias = second.value.machine;
  const started = await input.ensure(alias);
  return started.ok
    ? { kind: "started", placement: second.value }
    : { kind: "failed", alias, error: `could not start ${alias}: ${started.error}` };
}

/**
 * Starts one stopped machine of the tier that can take the card, and places on it. After a
 * failed start, `retry` tries the other stopped machines of the tier; else the error is returned.
 */
async function startInTier(
  input: Parameters<typeof placeEngineerStarting>[0],
  only: "regular" | "overflow",
  startable: readonly string[],
  retry: boolean,
): Promise<{ readonly placement?: Placement; readonly error?: string }> {
  const machines = input.machines ?? {};
  const failed = new Set<string>();
  let error: string | undefined;
  while (true) {
    const stopped = startable.filter(
      (alias) =>
        (machines[alias]?.overflow === true) === (only === "overflow") && !failed.has(alias),
    );
    const tried = await startOne(input, only, stopped);
    if (tried.kind === "started") return { placement: tried.placement };
    if (tried.kind === "none") return error === undefined ? {} : { error };
    error = tried.error;
    failed.add(tried.alias);
    if (!(only === "regular" && retry)) return { error };
  }
}

/**
 * Like `placeEngineer`, but when no running machine of a tier can take the card, starts one
 * stopped machine of that tier that has a provider and room. The order is: a running regular
 * machine, a stopped regular one started, a running overflow machine, a stopped overflow one
 * started. A free slot on a running machine of a tier always wins over a start. A machine that
 * fails to start is passed over, and the next tier is tried. With an overflow machine listed, the other
 * stopped regular machines are tried before overflow; otherwise one start is made per tier.
 * The start error is returned when nothing later takes the card.
 * A machine recorded `stopping` counts as not reachable: it is about to go down.
 */
export async function placeEngineerStarting(input: {
  readonly machines: Config["machines"];
  readonly project: string;
  readonly running: readonly SessionRow[];
  readonly reachable: ReadonlySet<string>;
  readonly excludeHq?: boolean;
  readonly maxEngineers?: number | undefined;
  readonly standaloneSlots?: number | undefined;
  readonly home?: ReadonlySet<string> | undefined;
  readonly fit?: CardFit | undefined;
  readonly diskFull?: ReadonlySet<string> | undefined;
  readonly unhealthy?: ReadonlyMap<string, string> | undefined;
  readonly verifierOnHq?: boolean | undefined;
  readonly loads?: ReadonlyMap<string, MachineLoad> | undefined;
  readonly cloneFailures?: ReadonlyMap<string, string> | undefined;
  readonly power: (alias: string) => MachinePowerRow | null;
  readonly ensure: (alias: string) => Promise<Result<void, string>>;
}): Promise<Result<Placement, string>> {
  const { machines } = input;
  if (machines === undefined) return placeEngineer(input);
  const reachable = new Set(
    [...input.reachable].filter((alias) => input.power(alias)?.state !== "stopping"),
  );
  const skips = new Map<string, LoadSkip>();
  const onLoadSkip = (skip: LoadSkip) => void skips.set(skip.machine, skip);
  const placed = (p: Placement): Result<Placement, string> =>
    ok(skips.size > 0 ? { ...p, skippedForLoad: [...skips.values()] } : p);
  const first = placeEngineer({ ...input, reachable, onLoadSkip });
  const startable = Object.entries(machines)
    .filter(
      ([alias, m]) =>
        m.provider !== undefined &&
        takesEngineers(alias, m, machines) &&
        !reachable.has(alias) &&
        input.power(alias)?.state === "stopped",
    )
    .map(([alias]) => alias);
  let startError: string | null = null;
  // Overflow stays last: with an overflow machine listed, the other stopped regular machines are
  // tried first after a failed start. Without one, a failed start is returned as it was.
  const retryRegular = Object.values(machines).some((m) => m.overflow === true);
  for (const only of TIER_ORDER) {
    const running = placeEngineer({ ...input, reachable, only, onLoadSkip });
    if (running.ok) return placed(running.value);
    const tried = await startInTier(input, only, startable, retryRegular);
    if (tried.placement !== undefined) return placed(tried.placement);
    startError = tried.error ?? startError;
  }
  return startError === null ? first : err(startError);
}

/** The machines that answer `devd --version`, and the workers whose devd differs from HQ's. */
export type Probed = {
  readonly reachable: ReadonlySet<string>;
  /** Each worker that exited 0 with a different non-empty version, to the version it printed. */
  readonly stale: ReadonlyMap<string, string>;
};

/**
 * The listed machines that answer now: `hq` when listed, and each other machine on which
 * `devd --version` exits 0 within 5 s and prints `version`. A worker that prints another
 * version is in `stale`, not in `reachable`. Any other failure leaves the machine out of both.
 */
export async function reachableMachines(
  transport: Transport,
  machines: Machines,
  version: string,
  _clock?: Clock,
): Promise<Probed> {
  const reachable = new Set<string>();
  const stale = new Map<string, string>();
  const remote: string[] = [];
  for (const alias of Object.keys(machines)) {
    if (alias === HQ_MACHINE) reachable.add(alias);
    else remote.push(alias);
  }
  const answers = await Promise.all(
    remote.map(async (alias): Promise<string | null> => {
      try {
        const res = await transport.exec(alias, ["devd", "--version"], {
          timeoutMs: PROBE_TIMEOUT_MS,
        });
        return res.ok && res.value.exitCode === 0 ? versionOfOutput(res.value.stdout) : null;
      } catch {
        return null;
      }
    }),
  );
  remote.forEach((alias, i) => {
    const found = answers[i];
    if (found === null || found === undefined || found === "") return;
    if (found === version) reachable.add(alias);
    else stale.set(alias, found);
  });
  return { reachable, stale };
}

/**
 * True when the worker `alias` is in the config, answers, and prints `version`. A worker on
 * another devd version is not usable: it may not know what HQ asks of it.
 */
export async function machineUsable(
  transport: Transport,
  machines: Config["machines"],
  alias: string,
  version: string,
): Promise<boolean> {
  const machine = machines?.[alias];
  if (machine === undefined || alias === HQ_MACHINE) return false;
  const probed = await reachableMachines(transport, { [alias]: machine }, version);
  return probed.reachable.has(alias);
}

/** Whether the config gives `alias` a cloud block, so a stopped machine can be started. */
export function machineCanStart(machines: Config["machines"], alias: string): boolean {
  return machines?.[alias]?.provider !== undefined && !startBarred(machines, alias);
}

/** True when `alias` has a cloud block but `engineers` is false: no automatic path starts it. */
export function startBarred(machines: Config["machines"], alias: string): boolean {
  const machine = machines?.[alias];
  return (
    machine?.provider !== undefined &&
    machines !== undefined &&
    !takesEngineers(alias, machine, machines)
  );
}
