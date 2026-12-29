/**
 * Replay sets: a frozen, ordered pick of replayable run manifests. The pick is a pure
 * function of the eligible manifests and K, so the same inputs give the same set.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ReplayCandidate } from "../core/store.ts";

export const SELECTION_RULE =
  "group by card class; each group newest landing first, ties by manifest id ascending; " +
  "take one from each group in turn, classes in name order, until K";

const SetItem = z.strictObject({
  manifest_id: z.string().min(1),
  card_id: z.string().min(1),
  card_class: z.string().min(1),
  landed_at: z.number(),
  card_title: z.string(),
  card_description: z.string(),
  acceptance_criteria: z.string(),
  first_message: z.string(),
  blobs: z.record(z.string(), z.strictObject({ sha256: z.string(), content: z.string() })),
});

const ReplaySet = z.strictObject({
  name: z.string().min(1),
  size: z.number().int().positive(),
  rule: z.string(),
  items: z.array(SetItem),
});
export type ReplaySet = z.infer<typeof ReplaySet>;

export type Selection =
  | { readonly ok: true; readonly chosen: readonly ReplayCandidate[] }
  | { readonly ok: false; readonly shortfall: string };

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Picks `size` candidates by the selection rule, or reports the shortfall per class. */
export function selectReplaySet(all: readonly ReplayCandidate[], size: number): Selection {
  const groups = new Map<string, ReplayCandidate[]>();
  for (const c of all) groups.set(c.card_class, [...(groups.get(c.card_class) ?? []), c]);
  const classes = [...groups.keys()].sort(byText);
  for (const g of groups.values()) {
    g.sort((a, b) => b.landed_at - a.landed_at || byText(a.manifest.run_id, b.manifest.run_id));
  }
  if (all.length < size) {
    const per = classes.map((k) => `${k}: ${groups.get(k)?.length ?? 0}`).join(", ");
    return { ok: false, shortfall: `shortfall: need ${size}, have ${all.length}; ${per}` };
  }
  const chosen: ReplayCandidate[] = [];
  for (let round = 0; chosen.length < size; round++) {
    for (const k of classes) {
      const next = groups.get(k)?.[round];
      if (next !== undefined && chosen.length < size) chosen.push(next);
    }
  }
  return { ok: true, chosen };
}

/** A positive whole number written in digits, or null. */
export function parseSize(text: string): number | null {
  return /^[1-9][0-9]*$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : null;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Replay sets, one JSON file each. A file is written once and never changed. */
export class ReplaySetStore {
  readonly #dir: string;

  constructor(dir: string) {
    this.#dir = dir;
  }

  #file(name: string): string {
    if (!NAME.test(name)) throw new Error(`bad set name "${name}"`);
    return join(this.#dir, `${name}.json`);
  }

  /** Stores a new set; refuses a name that is taken, and leaves the stored set as it is. */
  create(name: string, size: number, chosen: readonly ReplayCandidate[]): ReplaySet {
    const file = this.#file(name);
    if (existsSync(file)) throw new Error(`replay set ${name} already exists`);
    const set: ReplaySet = {
      name,
      size,
      rule: SELECTION_RULE,
      items: chosen.map((c) => ({
        manifest_id: c.manifest.run_id,
        card_id: c.manifest.card_id,
        card_class: c.card_class,
        landed_at: c.landed_at,
        card_title: c.manifest.card_title,
        card_description: c.manifest.card_description,
        acceptance_criteria: c.manifest.acceptance_criteria,
        first_message: c.manifest.first_message,
        blobs: Object.fromEntries(Object.entries(c.blobs).map(([k, v]) => [k, { ...v }])),
      })),
    };
    mkdirSync(this.#dir, { recursive: true });
    writeFileSync(file, `${JSON.stringify(set, null, 2)}\n`, { flag: "wx" });
    return set;
  }

  /** The stored set, or null when there is none of that name. */
  get(name: string): ReplaySet | null {
    const file = this.#file(name);
    return existsSync(file) ? ReplaySet.parse(JSON.parse(readFileSync(file, "utf8"))) : null;
  }

  /** The names of the stored sets, sorted. */
  names(): string[] {
    if (!existsSync(this.#dir)) return [];
    return readdirSync(this.#dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.slice(0, -5))
      .sort(byText);
  }
}
