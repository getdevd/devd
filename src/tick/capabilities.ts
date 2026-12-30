import { BUILTIN_CAPABILITIES, PROJECT_CAPABILITIES } from "../core/capability-names.ts";
import { apiKeyEnvOf, HQ_MACHINE } from "../core/config.ts";
import { verifierRepository } from "../core/repositories.ts";
import type { Store } from "../core/store.ts";
import {
  CAPABILITY_EVENT,
  CAPABILITY_RECHECK_MS,
  CAPABILITY_RUN_EVENT,
  type CapabilityRecord,
  type CapValue,
  capabilityNamesOf,
  capabilityValue,
  machineCheckCommand,
  projectCheckCommand,
  recordOf,
  sameRecord,
} from "../machines/capabilities.ts";
import { repoCapabilities } from "../pmv/landed-env.ts";
import { cardRecords, criterionBlock, hostsOfCriteria } from "../pmv/pmv.ts";
import { newestRequest, resultOf } from "../pmv/rehearsal.ts";
import { verifierCriteria } from "../pmv/report.ts";
import { pendingCards } from "./done.ts";
import type { TickCtx } from "./pass.ts";

/** One check to run on a machine: the key of its answer and the shell command. */
type CapItem = { readonly key: string; readonly command: string };

/** What a landed card's verifier criteria ask of a machine. */
export type CardNeeds = {
  readonly names: readonly string[];
  /** The machines that `host:` lines name (`hq` or a worker); each is met only by that machine. */
  readonly hosts: readonly string[];
  /** The repo config's own capability checks: name to command. */
  readonly extra: Readonly<Record<string, string>>;
};

/** What the verifier criteria of `card` need, read from the newest card text. */
export function cardNeeds(ctx: TickCtx, card: string, repo: string | undefined): CardNeeds {
  const records = cardRecords(ctx.store, card);
  const wanted = verifierCriteria(records);
  const extra = repo === undefined ? {} : repoCapabilities(repo);
  const names = new Set<string>();
  for (const n of wanted)
    for (const name of capabilityNamesOf(
      criterionBlock(records, n)?.tools ?? [],
      Object.keys(extra),
    ))
      names.add(name);
  const machines = ctx.config.machines ?? {};
  const hosts = hostsOfCriteria(records, wanted).filter(
    (h) => h === HQ_MACHINE || Object.hasOwn(machines, h),
  );
  return { names: [...names].sort(), hosts, extra };
}

/** The newest stored answer of a machine, or null when it has none. */
function capabilityRecord(store: Store, machine: string): CapabilityRecord | null {
  const e = store.eventWhere(CAPABILITY_EVENT, { machine }, "newest");
  return e === null ? null : recordOf(e.data);
}

/** The machines that are checked: HQ, and each worker not recorded as stopped. */
export function runningMachines(ctx: TickCtx): string[] {
  const workers = Object.keys(ctx.config.machines ?? {})
    .filter((m) => m !== HQ_MACHINE)
    .filter((m) => (ctx.store.getMachinePower(m)?.state ?? "running") === "running")
    .sort();
  return [HQ_MACHINE, ...workers];
}

/** The cards that have a rehearsal request with no stored result. */
function rehearsingCards(ctx: TickCtx): string[] {
  const cards = new Set(
    ctx.store.eventsOfKind("rehearsal.requested").map((e) => String(e.data.card)),
  );
  return [...cards].filter((card) => {
    const request = newestRequest(ctx.store, card);
    return request !== null && resultOf(ctx.store, card, request.id) === null;
  });
}

/** The cards whose needs count, each with its repo: the pending landed cards and the open rehearsals. */
function askingCards(ctx: TickCtx): { card: string; repo: string | undefined }[] {
  const out: { card: string; repo: string | undefined }[] = [];
  const pending = new Set<string>();
  for (const p of Object.values(ctx.config.projects ?? {}))
    if (p.connection !== undefined) for (const c of pendingCards(ctx, p.connection)) pending.add(c);
  for (const { card_id: card, repo: recorded } of ctx.store.mergedLandings()) {
    if (!pending.has(card)) continue;
    const landing = ctx.store.newestLanding(card);
    out.push({ card, repo: verifierRepository(ctx.config, ctx.store, card, landing) ?? recorded });
  }
  for (const card of rehearsingCards(ctx))
    out.push({ card, repo: verifierRepository(ctx.config, ctx.store, card, null) });
  return out;
}

/** The names and repo checks that the landed cards and the open rehearsals of all projects ask for. */
function landedNeeds(ctx: TickCtx): { names: Set<string>; extra: Record<string, string> } {
  const names = new Set<string>();
  const extra: Record<string, string> = {};
  for (const { card, repo } of askingCards(ctx)) {
    const need = cardNeeds(ctx, card, repo);
    for (const n of need.names) names.add(n);
    Object.assign(extra, need.extra);
  }
  return { names, extra };
}

/** Runs the checks of one machine through the seam; a failed run leaves every key `unknown`. */
async function runItems(
  ctx: TickCtx,
  machine: string,
  items: readonly CapItem[],
): Promise<Record<string, CapValue>> {
  try {
    return { ...(await ctx.seams.capabilityRun?.(machine, items)) };
  } catch {
    return {};
  }
}

/** The key of a project's answer in a run. */
const projectKey = (project: string, name: string): string => `${project}/${name}`;

type Plan = { items: CapItem[]; fixed: Record<string, CapValue> };

/** The checks of one project's two capabilities: a fixed answer, or a command to run. */
function projectPlan(
  ctx: TickCtx,
  project: string,
  wanted: (key: string) => boolean,
  into: Plan,
): void {
  const p = ctx.config.projects?.[project];
  const staging = projectKey(project, "staging-signin");
  if (wanted(staging)) {
    if (p?.verifier_staging === undefined) into.fixed[staging] = "false";
    else into.items.push({ key: staging, command: projectCheckCommand("staging-signin", null) });
  }
  const tracker = projectKey(project, "tracker-key");
  if (!wanted(tracker)) return;
  const connection =
    p?.connection === undefined ? undefined : ctx.config.connections?.[p.connection];
  const env = connection === undefined ? undefined : apiKeyEnvOf(connection);
  if (env === undefined) into.fixed[tracker] = "false";
  else if (env === null) into.fixed[tracker] = "true";
  else into.items.push({ key: tracker, command: projectCheckCommand("tracker-key", env) });
}

/** The machine-wide and per-project checks that make up the answer for `names`. */
function plan(
  ctx: TickCtx,
  names: readonly string[],
  extra: Readonly<Record<string, string>>,
  only: ReadonlySet<string> | null,
): Plan {
  const out: Plan = { items: [], fixed: {} };
  const wanted = (key: string) => only === null || only.has(key);
  for (const name of names)
    if (wanted(name)) out.items.push({ key: name, command: machineCheckCommand(name, extra) });
  for (const project of Object.keys(ctx.config.projects ?? {})) {
    if (only !== null && ![...only].some((k) => k.startsWith(`${project}/`))) continue;
    projectPlan(ctx, project, wanted, out);
  }
  return out;
}

/** Folds the keyed answers into a record, on top of `base`. */
function merged(
  base: CapabilityRecord | null,
  answers: Readonly<Record<string, CapValue>>,
  asked: readonly string[],
): CapabilityRecord {
  const values: Record<string, CapValue> = { ...base?.values };
  const projects: Record<string, Record<string, CapValue>> = {};
  for (const [p, set] of Object.entries(base?.projects ?? {})) projects[p] = { ...set };
  for (const key of asked) {
    const value = answers[key] ?? "unknown";
    const slash = key.indexOf("/");
    if (slash > 0 && PROJECT_CAPABILITIES.includes(key.slice(slash + 1))) {
      const p = key.slice(0, slash);
      projects[p] = { ...projects[p], [key.slice(slash + 1)]: value };
    } else values[key] = value;
  }
  return { values, projects };
}

/** The keys that a machine has no answer for yet. */
function missingKeys(
  ctx: TickCtx,
  prev: CapabilityRecord | null,
  machineNames: readonly string[],
): string[] {
  const missing = machineNames.filter((n) => prev?.values[n] === undefined);
  for (const project of Object.keys(ctx.config.projects ?? {}))
    for (const n of PROJECT_CAPABILITIES)
      if (prev?.projects[project]?.[n] === undefined) missing.push(projectKey(project, n));
  return missing;
}

/** Checks one machine when it is due, or when a name has no answer; stores the answer if it changed. */
async function checkMachine(
  ctx: TickCtx,
  machine: string,
  machineNames: readonly string[],
  extra: Readonly<Record<string, string>>,
): Promise<void> {
  const last = ctx.store.eventWhere(CAPABILITY_RUN_EVENT, { machine }, "newest");
  const started = ctx.store.getMachinePower(machine)?.changed_at ?? 0;
  const prev = capabilityRecord(ctx.store, machine);
  const due =
    last === null || ctx.life.clock.now() - last.at >= CAPABILITY_RECHECK_MS || started > last.at;
  const missing = missingKeys(ctx, prev, machineNames);
  if (!due && missing.length === 0) return;
  const { items, fixed } = plan(ctx, machineNames, extra, due ? null : new Set(missing));
  const answers = { ...fixed, ...(await runItems(ctx, machine, items)) };
  const asked = [...items.map((i) => i.key), ...Object.keys(fixed)];
  if (due) ctx.store.appendEvent(CAPABILITY_RUN_EVENT, { machine });
  const next = merged(due ? null : prev, answers, asked);
  if (prev === null || !sameRecord(prev, next))
    ctx.store.appendEvent(CAPABILITY_EVENT, {
      machine,
      values: next.values,
      projects: next.projects,
    });
}

/**
 * Rule: keeps what each running machine has, as `machine.capabilities` events. A machine is
 * checked on the first pass, on the first pass after it starts, and once an hour after; a
 * name that a landed card newly needs is checked on the next pass. An event is stored only
 * when the answer changed. A check that cannot run is stored as `unknown`.
 */
export async function capabilityPass(ctx: TickCtx): Promise<void> {
  if (ctx.seams.capabilityRun === undefined) return;
  const { names: needed, extra } = landedNeeds(ctx);
  const builtin = BUILTIN_CAPABILITIES.filter((n) => !PROJECT_CAPABILITIES.includes(n));
  const machineNames = [...new Set([...builtin, ...needed])].sort();
  for (const machine of runningMachines(ctx)) await checkMachine(ctx, machine, machineNames, extra);
}

/** True when `machine` has every name for `project` and meets each named host. */
export function machineFits(
  store: Store,
  machine: string,
  project: string,
  need: Pick<CardNeeds, "names" | "hosts">,
): boolean {
  if (need.hosts.some((h) => h !== machine)) return false;
  const record = capabilityRecord(store, machine);
  return need.names.every((n) => capabilityValue(record, project, n) === "true");
}

/** For each machine, the names it lacks (`false` or `unknown`); a host the machine is not counts as that host. */
export function lacks(
  store: Store,
  machines: readonly string[],
  project: string,
  need: Pick<CardNeeds, "names" | "hosts">,
): { machine: string; missing: string[]; unknown: string[] }[] {
  return machines.map((machine) => {
    const record = capabilityRecord(store, machine);
    const missing = need.names.filter((n) => capabilityValue(record, project, n) === "false");
    const unknown = need.names.filter((n) => capabilityValue(record, project, n) === "unknown");
    for (const h of need.hosts) if (h !== machine) missing.push(`host:${h}`);
    return { machine, missing, unknown };
  });
}
