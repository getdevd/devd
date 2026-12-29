import { readCriteria } from "../core/card-criteria.ts";
import type { ReviewCase, ReviewRecord } from "./review.ts";
import { atPlace, blocking } from "./review-gate.ts";

/**
 * The partial set. A card may land in several parts, so a review must not fail a change for a
 * criterion that the change does not build. A partial case is a clean case whose card has one
 * more numbered criterion, untagged, taken from another case whose files the change does not
 * touch. A control case is a planted case with the same added criterion: it shows that the
 * review still finds the defect.
 *
 * Both kinds are ordinary `clean` and `planted` cases, so an older build can run the set. The
 * names say which they are: `<clean>-partial` and `<planted>-control`.
 */

/** The lines of the `## <name>` section, or null when the card has none. */
function section(description: string, name: string): { lines: string[]; at: number } | null {
  const lines = description.split("\n");
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${name}`.toLowerCase());
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith("## "));
  return { lines: end < 0 ? rest : rest.slice(0, end), at: start + 1 };
}

/** The assert text of the first criterion of the card; null when it has none or they do not validate. */
export function donorCriterion(description: string): string | null {
  const read = readCriteria(description);
  const text = read.ok ? read.value[0]?.assert.replace(/\s+/g, " ").trim() : undefined;
  return text === undefined || text === "" ? null : text;
}

/** The card text with `text` added as the next criterion record, of kind pre-merge; null when it has none. */
export function addCriterion(description: string, text: string): string | null {
  const s = section(description, "Acceptance criteria");
  const read = readCriteria(description);
  if (s === null || !read.ok || read.value.length === 0) return null;
  const lines = description.split("\n");
  // The record follows the last non-blank line of the section.
  let last = s.at + s.lines.length - 1;
  while (last > s.at && (lines[last] ?? "").trim() === "") last--;
  lines.splice(
    last + 1,
    0,
    `C${read.value.length + 1} | kind: pre-merge | assert: ${text.replace(/\s+/g, " ")}`,
  );
  return lines.join("\n");
}

/** The paths the `## Files` section of the card names: each token with a slash or an extension. */
export function filesOf(description: string): string[] {
  const s = section(description, "Files");
  if (s === null) return [];
  const paths = s.lines.join("\n").match(/[\w@.-]+(?:\/[\w@.*-]*)+|[\w@-]+\.[A-Za-z]{1,5}\b/g);
  return [...new Set(paths ?? [])].map((p) => p.replace(/\/+$/, ""));
}

/** The first path of `files` that is a changed file or holds one; null when they share none. */
export function sharedPath(files: readonly string[], changed: readonly string[]): string | null {
  return (
    files.find((p) =>
      changed.some((c) => c === p || c.startsWith(`${p}/`) || p.startsWith(`${c}/`)),
    ) ?? null
  );
}

type Built = { readonly built: ReviewCase[]; readonly left: string[] };

/**
 * The card text of `c` with a criterion from the first donor whose files the change does not
 * touch, or why no donor fits. A pair that shares a path is refused.
 */
function descriptionWithDonor(
  c: ReviewCase,
  donors: readonly ReviewCase[],
  changed: readonly string[],
): { description: string } | { reason: string } {
  let reason = "no other case has a criterion";
  for (const d of donors) {
    const text = d.card.id === c.card.id ? null : donorCriterion(d.card.description);
    if (text === null) continue;
    const shared = sharedPath(filesOf(d.card.description), changed);
    if (shared !== null) {
      reason = `every donor shares a path with the change (${d.name}: ${shared})`;
      continue;
    }
    const description = addCriterion(c.card.description, text);
    return description === null ? { reason: "the card has no numbered criteria" } : { description };
  }
  return { reason };
}

/** Each `base` case with an added criterion; `changedOf` gives the files of a case's change. */
function withDonor(
  bases: readonly ReviewCase[],
  donors: readonly ReviewCase[],
  changedOf: ReadonlyMap<string, readonly string[]>,
  suffix: string,
  most: number,
): Built {
  const built: ReviewCase[] = [];
  const left: string[] = [];
  for (const c of bases) {
    if (built.length >= most) break;
    const res = descriptionWithDonor(c, donors, changedOf.get(c.name) ?? []);
    if ("reason" in res) left.push(`${c.name}: ${res.reason}`);
    else
      built.push({
        ...c,
        name: `${c.name}${suffix}`,
        card: { ...c.card, description: res.description },
      });
  }
  return { built, left };
}

/**
 * The partial and control cases of a set of clean and planted cases. `changedOf` maps a case
 * name to the files its change touches.
 */
export function buildPartial(
  cases: readonly ReviewCase[],
  changedOf: ReadonlyMap<string, readonly string[]>,
  most: number,
): { partial: ReviewCase[]; control: ReviewCase[]; left: string[] } {
  const clean = cases.filter((c) => c.kind === "clean");
  const planted = cases.filter((c) => c.kind === "planted");
  // A planted case changes the files of its clean twin.
  const changed = new Map(changedOf);
  for (const p of planted) {
    const twin = p.defect?.twin;
    if (twin !== undefined && !changed.has(p.name)) changed.set(p.name, changedOf.get(twin) ?? []);
  }
  const partial = withDonor(clean, clean, changed, "-partial", most);
  const control = withDonor(planted, clean, changed, "-control", most);
  return {
    partial: partial.built,
    control: control.built,
    left: [...partial.left, ...control.left],
  };
}

export type CaseGrade = {
  readonly name: string;
  readonly passed: boolean;
  readonly reason: string;
};

/** A trial that gives no verdict to grade: a missing record, an error or no verdict. */
const unusable = (r: ReviewRecord | undefined): string | null => {
  if (r === undefined) return "no trial";
  if (r.outcome === "error") return "error trial";
  if (r.outcome === "no-verdict") return "no-verdict trial";
  return null;
};

/** Why a case fails, or null when its trials all pass; `place` is the defect of a control case. */
function failure(trials: readonly ReviewRecord[], place: ReviewCase["defect"]): string | null {
  if (trials.length === 0) return "no trial";
  for (const t of trials) {
    const bad = unusable(t);
    if (bad !== null) return bad;
    if (place === undefined && t.findings.some(blocking)) return "a blocking finding";
    if (place !== undefined && !t.findings.some((f) => blocking(f) && atPlace(f, place)))
      return "no blocking finding at the defect";
  }
  return null;
}

/**
 * One grade per case of the set, from the records of `devd eval review`. A partial case (a clean
 * case) passes when its trials have no blocking finding, whatever its `criterion_ref`. A control
 * case (a planted case) passes only when every trial has a blocking finding at the planted
 * defect. A missing, `error` or `no-verdict` trial fails the case.
 */
export function gradeCases(
  records: readonly ReviewRecord[],
  cases: readonly ReviewCase[],
): CaseGrade[] {
  return cases.map((c) => {
    const why = failure(
      records.filter((r) => r.case === c.name),
      c.kind === "planted" ? c.defect : undefined,
    );
    return { name: c.name, passed: why === null, reason: why ?? "" };
  });
}
