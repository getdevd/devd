/**
 * What each phase of a criterion can do, as data. A criterion names its phase (`when`) and its
 * needs (`host`, `repo`, `tools` and `actor` fields). Code compares the needs with the phase's entry by
 * lookup; no word list reads the criterion text.
 */

import { z } from "zod";
import { isCapabilityName, validCapabilityNames } from "../core/capability-names.ts";
import {
  CRITERION_KINDS,
  type CriterionKind,
  type CriterionRecord,
  NEED_NAMES,
} from "../core/card-criteria.ts";

export type Phase = CriterionKind;
export const PHASES: readonly Phase[] = CRITERION_KINDS;

/** The yes-or-no capabilities of a phase. */
const FlagName = z.enum(["write", "secrets", "network", "installed"]);
const FLAGS: readonly z.infer<typeof FlagName>[] = FlagName.options;

/** What one phase can do. `hosts` holds the machines it can run on; `*` means any. */
export type PhaseEntry = {
  readonly network: boolean;
  readonly secrets: boolean;
  readonly write: boolean;
  readonly installed: boolean;
  /** Whether a person acts in this phase. Absent counts as false. */
  readonly person?: boolean;
  readonly hosts: readonly string[];
  readonly minutes: number;
};

/** What a criterion asks of its phase. A field it does not name is not needed. */
type Needs = {
  readonly network?: boolean;
  readonly secrets?: boolean;
  readonly write?: boolean;
  readonly installed?: boolean;
  readonly person?: boolean;
  readonly minutes?: number;
};

export type PhaseTable = Partial<Record<Phase, PhaseEntry>>;

/** The longest run, in minutes, that pmv allows for one check. */
const PMV_MINUTES = 9;

export const PHASE_TABLE: Readonly<Record<Phase, PhaseEntry>> = {
  unit: {
    network: false,
    secrets: false,
    write: false,
    installed: false,
    hosts: ["*"],
    minutes: 10,
  },
  "pre-merge": {
    network: true,
    secrets: true,
    write: true,
    installed: false,
    hosts: ["*"],
    minutes: 60,
  },
  "post-merge": {
    network: false,
    secrets: false,
    write: false,
    installed: false,
    hosts: ["hq", "local"],
    minutes: PMV_MINUTES,
  },
  "post-deploy": {
    network: true,
    secrets: true,
    write: false,
    installed: true,
    hosts: ["*"],
    minutes: 120,
  },
  e2e: {
    network: true,
    secrets: true,
    write: false,
    installed: true,
    hosts: ["*"],
    minutes: 120,
  },
};

/**
 * What a name in a `host:`, `repo:` or `tools:` line asks of the phase. A name that is not here
 * asks for nothing, except a host, which must also be one that the phase runs on.
 */
const NEEDS: Readonly<Record<(typeof NEED_NAMES)[number], Needs>> = {
  person: { person: true },
  "staging-write": { write: true, network: true, secrets: true },
  "live-post": { write: true, network: true, secrets: true },
  browser: { network: true },
  "computer-use": { network: true },
  network: { network: true },
  secrets: { secrets: true },
  "installed-release": { installed: true },
  "full-suite": { minutes: 10 },
  "long-run": { minutes: 30 },
};

const NEEDS_NAMES: ReadonlySet<string> = new Set(NEED_NAMES);

/** The phases that `table` has no entry for. */
export function uncoveredPhases(table: PhaseTable): Phase[] {
  return PHASES.filter((p) => table[p] === undefined);
}

/** Adds what the names ask for to `into`. */
function addNeeds(
  into: { -readonly [K in keyof Needs]: Needs[K] },
  names: readonly string[],
): void {
  for (const name of names) {
    const key = NEED_NAMES.find((k) => k === name);
    const n: Needs | undefined = key === undefined ? undefined : NEEDS[key];
    if (n === undefined) continue;
    for (const key of FLAGS) if (n[key] === true) into[key] = true;
    if (n.person === true) into.person = true;
    if (n.minutes !== undefined) into.minutes = Math.max(into.minutes ?? 0, n.minutes);
  }
}

/** What a criterion needs, read from its `host`, `repo`, `tools` and `actor` fields. */
function needsOf(c: CriterionRecord): { needs: Needs; hosts: string[] } {
  const needs: { -readonly [K in keyof Needs]: Needs[K] } = {};
  const hosts = c.host === null ? [] : [c.host.toLowerCase()];
  addNeeds(needs, [
    ...c.tools.map((t) => t.toLowerCase()),
    ...(c.repo === null ? [] : [c.repo.toLowerCase()]),
    ...hosts,
    ...(c.actor === null ? [] : [c.actor]),
  ]);
  return { needs, hosts };
}

/** The capabilities (and run time) that `needs` asks for and `entry` lacks, in words. */
function missingOf(
  needs: Needs,
  hosts: readonly string[],
  entry: PhaseEntry,
): { capability: string; key: string }[] {
  const missing: { capability: string; key: string }[] = [];
  for (const key of FLAGS)
    if (needs[key] === true && !entry[key]) missing.push({ capability: key, key });
  if (needs.person === true && entry.person !== true)
    missing.push({ capability: "a person's action", key: "person" });
  if (needs.minutes !== undefined && needs.minutes > entry.minutes)
    missing.push({ capability: `${needs.minutes} minutes of run time`, key: "minutes" });
  if (!entry.hosts.includes("*"))
    for (const host of hosts)
      if (host !== "" && !entry.hosts.includes(host))
        missing.push({ capability: `host ${host}`, key: "host" });
  return missing;
}

/** The phases of `table` whose entry has every capability that `needs` asks for. */
function phasesThatFit(needs: Needs, hosts: readonly string[], table: PhaseTable): Phase[] {
  return PHASES.filter((p) => {
    const entry = table[p];
    return entry !== undefined && missingOf(needs, hosts, entry).length === 0;
  });
}

/**
 * The FAIL finding line for one criterion whose needs its phase cannot meet, or null. It names
 * each missing capability and the phases that have all of them.
 */
export function fitFinding(
  c: CriterionRecord,
  table: PhaseTable = PHASE_TABLE,
  extraCapabilities: readonly string[] = [],
): string | null {
  const n = c.n;
  const phase = c.kind;
  const entry = table[phase];
  if (entry === undefined) return null;
  if (c.actor === "verifier") {
    const unknown = c.tools.find(
      (w) => !NEEDS_NAMES.has(w.toLowerCase()) && !isCapabilityName(w, extraCapabilities),
    );
    if (unknown !== undefined)
      return `- [high] FAIL: criterion ${n} names the tool \`${unknown}\` in its tools field, which is not a capability. Valid names: ${[...NEEDS_NAMES, validCapabilityNames(extraCapabilities)].join(", ")}.`;
  }
  const { needs, hosts } = needsOf(c);
  const missing = missingOf(needs, hosts, entry);
  if (missing.length === 0) return null;
  const tail = missing.some((m) => m.key === "person")
    ? "Automate the step or move it out of the criterion."
    : "Move it to one of those phases.";
  const fits = phasesThatFit(needs, hosts, table);
  const where =
    fits.length === 0 ? "no phase has them all" : `phases that have them: ${fits.join(", ")}`;
  return `- [high] FAIL: criterion ${n} is tagged [${phase}] but needs ${missing.map((m) => m.capability).join(", ")}, which that phase lacks, so it can never pass (${where}). ${tail}`;
}
