import { HQ_MACHINE } from "../core/config.ts";
import type { Transport } from "../remote/transport.ts";
import { readWorker, writeCommand, writeInput } from "../remote/worker-project.ts";

/** The project keys that HQ's config owns: a worker holds HQ's value of each, never its own. */
export const SYNCED_PROJECT_KEYS: readonly string[] = ["teams", "card_team", "owns"];

const CALL_MS = 30_000;
/** The writes of one sync: a changed file is read and written again once. */
const ATTEMPTS = 2;

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** What one sync of one worker found: the lines that name a worker, project and key still wrong. */
export type ConfigSyncResult = {
  readonly machine: string;
  /** True when the worker did not answer; it is named and its keys are unproven. */
  readonly down: boolean;
  /** One line per project and key that differs from HQ after the sync. Empty: in sync. */
  readonly mismatches: readonly string[];
  /** True when this sync wrote the worker's file. */
  readonly wrote: boolean;
};

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The worker config with each synced key (`teams`, `card_team`, `owns`) of each project it holds
 * set to HQ's value, and removed where HQ omits it. A project the worker lacks is left to the
 * spawn setup. A worker moves cards through HQ, so it judges them against HQ's `owns`.
 */
function withHqKeys(worker: Json, hq: unknown, machine: string, missing: boolean): Json {
  const slots = workerSlots(worker, hq, machine);
  const base: Json = slots === undefined ? worker : { ...worker, engineer_slots: slots };
  return withHqProjectKeys(missing ? base : withHqSignin(base, hq), hq);
}

/** The machine key HQ owns: a worker holds HQ's `staging_signin`, and none where HQ has none. */
const SIGNIN_KEY = "staging_signin";

/** `worker` with `staging_signin` set to HQ's value, or removed where HQ omits it. */
function withHqSignin(worker: Json, hq: unknown): Json {
  const next: Json = { ...worker };
  if (isObject(hq) && Object.hasOwn(hq, SIGNIN_KEY)) next[SIGNIN_KEY] = hq[SIGNIN_KEY];
  else delete next[SIGNIN_KEY];
  return next;
}

/** The `slots` of `machines.<machine>` in HQ's config, when it is a whole number of 1 or more. */
function hqSlots(hq: unknown, machine: string): number | undefined {
  const m = isObject(hq) && isObject(hq.machines) ? hq.machines[machine] : undefined;
  const n = isObject(m) ? m.slots : undefined;
  return typeof n === "number" && Number.isInteger(n) && n >= 1 ? n : undefined;
}

/**
 * The slots HQ gives `machine`, for a worker that has a config file. A worker with no config is
 * left to the spawn setup, as for a project it lacks.
 */
function workerSlots(worker: Json, hq: unknown, machine: string): number | undefined {
  return Object.keys(worker).length === 0 ? undefined : hqSlots(hq, machine);
}

function withHqProjectKeys(worker: Json, hq: unknown): Json {
  const hqProjects = isObject(hq) && isObject(hq.projects) ? hq.projects : {};
  if (!isObject(worker.projects)) return worker;
  const projects: Json = { ...worker.projects };
  for (const [name, mine] of Object.entries(projects)) {
    const theirs = hqProjects[name];
    if (!isObject(mine) || !isObject(theirs)) continue;
    const next: Json = { ...mine };
    for (const key of SYNCED_PROJECT_KEYS) {
      if (Object.hasOwn(theirs, key)) next[key] = theirs[key];
      else delete next[key];
    }
    projects[name] = next;
  }
  return { ...worker, projects };
}

/** The line for `staging_signin` when a worker with a config file holds another value than HQ. */
function signinDifference(machine: string, worker: Json, hq: unknown, why: string): string[] {
  const theirs = isObject(hq) ? hq[SIGNIN_KEY] : undefined;
  if (same(worker[SIGNIN_KEY], theirs)) return [];
  return [`machine ${machine}: key ${SIGNIN_KEY} differs from HQ: ${why}`];
}

/** The lines for each synced key of each project where `worker` differs from `hq`. */
function differences(
  machine: string,
  read: { text: string; json: Json },
  hq: unknown,
  why: string,
): string[] {
  const worker = read.json;
  const hqProjects = isObject(hq) && isObject(hq.projects) ? hq.projects : {};
  const mine = isObject(worker.projects) ? worker.projects : {};
  const lines: string[] = read.text.trim() === "" ? [] : signinDifference(machine, worker, hq, why);
  for (const [name, entry] of Object.entries(mine)) {
    const theirs = hqProjects[name];
    if (!isObject(entry) || !isObject(theirs)) continue;
    for (const key of SYNCED_PROJECT_KEYS)
      if (!same(entry[key], theirs[key]))
        lines.push(`machine ${machine}: project ${name} key ${key} differs from HQ: ${why}`);
  }
  return lines;
}

type Attempt =
  | { readonly kind: "same" }
  | { readonly kind: "wrote" }
  | { readonly kind: "race" }
  | { readonly kind: "fail"; readonly why: string };

/** One read, change and compare-and-rename write of the worker's file. */
async function attemptOnce(
  transport: Transport,
  machine: string,
  hq: unknown,
  read: { text: string; json: Json },
): Promise<Attempt> {
  const next = withHqKeys(read.json, hq, machine, read.text.trim() === "");
  if (same(next, read.json)) return { kind: "same" };
  const res = await transport.exec(machine, writeCommand(), {
    timeoutMs: CALL_MS,
    stdin: writeInput(read.text, `${JSON.stringify(next, null, 2)}\n`),
  });
  if (!res.ok) return { kind: "fail", why: `cannot write: ${res.error.kind}` };
  if (res.value.exitCode === 0) return { kind: "wrote" };
  if (res.value.exitCode === 3) return { kind: "race" };
  return { kind: "fail", why: `cannot write: exit ${res.value.exitCode}` };
}

/** Every synced key of every project of HQ, named as differing for one reason. */
function allKeys(machine: string, hq: unknown, why: string): string[] {
  const names = isObject(hq) && isObject(hq.projects) ? Object.keys(hq.projects) : [];
  const slots =
    hqSlots(hq, machine) === undefined
      ? []
      : [
          `machine ${machine}: key engineer_slots differs from HQ machines.${machine}.slots: ${why}`,
        ];
  slots.push(`machine ${machine}: key ${SIGNIN_KEY} differs from HQ: ${why}`);
  return slots.concat(
    names.flatMap((name) =>
      SYNCED_PROJECT_KEYS.map(
        (key) => `machine ${machine}: project ${name} key ${key} differs from HQ: ${why}`,
      ),
    ),
  );
}

/** What a failed read of a worker's file means: a worker that is down, or a file that cannot be read. */
function unreadable(machine: string, hq: unknown, error: string): Partial<ConfigSyncResult> {
  return /: (unreachable|timeout)$/.test(error)
    ? { down: true, mismatches: [`machine ${machine}: down: ${error}`] }
    : { mismatches: allKeys(machine, hq, error) };
}

/**
 * Makes one worker hold HQ's synced keys (`teams`, `card_team`, `owns`) for each project it lists. It reads the
 * worker's file, changes only those keys, and writes with a compare-and-rename, so a write
 * that races another is read again. A second sync finds nothing to write.
 */
export async function syncProjectKeys(
  transport: Transport,
  machine: string,
  hq: unknown,
): Promise<ConfigSyncResult> {
  const result = (r: Partial<ConfigSyncResult>): ConfigSyncResult => ({
    machine,
    down: false,
    mismatches: [],
    wrote: false,
    ...r,
  });
  if (machine === HQ_MACHINE) return result({});
  let wrote = false;
  let why = "unchanged";
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const read = await readWorker(transport, machine, CALL_MS);
    if (!read.ok) return result(unreadable(machine, hq, read.error));
    const one = await attemptOnce(transport, machine, hq, read.value);
    if (one.kind === "same") return result({ wrote });
    if (one.kind === "fail") {
      why = one.why;
      break;
    }
    wrote = wrote || one.kind === "wrote";
    why = one.kind === "race" ? "the file changed while it was written" : why;
  }
  const after = await readWorker(transport, machine, CALL_MS);
  if (!after.ok) return result({ wrote, mismatches: [`machine ${machine}: ${after.error}`] });
  return result({ wrote, mismatches: differences(machine, after.value, hq, why) });
}
