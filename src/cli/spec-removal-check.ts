import {
  type DecidedEntry,
  parseDecided,
  REMOVAL_MAX_NAMES,
  type Removal,
  removalOf,
} from "../core/card-sections.ts";
import type { Config } from "../core/config.ts";
import { cardEdit, type Refusal, typedRefusal } from "../core/refusal.ts";
import type { NameDeps } from "./review-spec-names.ts";
import { fetched, type Snapshot, targetsOf } from "./spec-origin-check.ts";

/** The one limit of the history lookup for one entry, in ms. */
export const REMOVAL_LIMIT_MS = 10_000;

/** One commit of the history: its full id, subject and body. */
type Commit = { readonly id: string; readonly subject: string; readonly body: string };

/** What the removal check found: the refusal (null when none) and one prompt fact per cited commit. */
export type RemovalResult = { readonly refusal: Refusal | null; readonly facts: readonly string[] };

const FACT_LABEL =
  "Fact from the git history of the repo, computed by code (not part of the draft):";

const entryLine = (e: DecidedEntry): string =>
  `${e.id} | scope: ${e.scope} | topic: ${e.topic} | reason: ${e.reason}`;

const shown = (c: Commit): string => `${c.id} ${c.subject}`;

/** The typed refusal of a removal entry; `entry` is the entry line that failed. */
export function removalRefusal(id: string, detail: string): Refusal {
  return typedRefusal(
    "removal-uncited",
    "spec-review.removal",
    cardEdit(
      `in ${id}, name each thing it takes away in backticks and add \`| kept-by: <how the protection stays>\` to its reason`,
    ),
    detail,
    "a removal entry (topic starts with remove, delete, drop, weaken or retire) with up to 5 backticked names, a `kept-by` text (an `added-by` is optional; when written it holds the oldest commit of each name or none)",
    "fix the entry of the card and run the spec review again",
  );
}

function refused(
  removal: Removal,
  problems: readonly string[],
  lines: readonly string[],
): RemovalResult {
  const { entry } = removal;
  const detail = [
    `removal entry ${entry.id} is refused: ${problems.join("; ")}`,
    ...lines,
    `entry: ${entryLine(entry)}`,
  ].join("\n");
  return { refusal: removalRefusal(entry.id, detail), facts: [] };
}

/** The checkout that holds the entry's scope at origin; the first target when none does. */
async function snapshotFor(
  snaps: readonly Snapshot[],
  scope: string,
): Promise<Snapshot | string | undefined> {
  const prefix = scope.split(/[*?[{]/)[0]?.replace(/\/[^/]*$/, "") ?? "";
  if (snaps.length > 1 && prefix !== "" && scope !== "any") {
    for (const s of snaps) {
      const r = await s.run(["ls-tree", "--name-only", s.sha, "--", prefix], REMOVAL_LIMIT_MS);
      if (r.slow || r.out === null)
        return `the repo that holds \`${scope}\` could not be read at origin`;
      if ((r.out ?? "").trim() !== "") return s;
    }
  }
  return snaps[0];
}

type Lookup = { readonly oldest: Commit | null } | { readonly problem: string };

/** The oldest commit of the default branch at origin whose change adds or removes `name`. */
async function oldestOf(
  snap: Snapshot,
  name: string,
  startedAt: number,
  now: () => number,
): Promise<Lookup> {
  const left = REMOVAL_LIMIT_MS - (now() - startedAt);
  const timeout = `the history lookup of \`${name}\` timed out (limit ${REMOVAL_LIMIT_MS / 1000} s)`;
  if (left <= 0) return { problem: timeout };
  const run = await snap.run(
    ["log", `-S${name}`, "--reverse", "--format=%H%x1f%s%x1f%b%x1e", snap.sha, "--"],
    left,
  );
  if (run.slow) return { problem: timeout };
  if (run.out === null) return { problem: `the history of \`${name}\` could not be read` };
  const first = run.out.split("\x1e")[0]?.trim() ?? "";
  if (first === "") return { oldest: null };
  const [id = "", subject = "", body = ""] = first.split("\x1f");
  return { oldest: { id, subject: subject.trim(), body: body.trim() } };
}

/** The problems of the two fields of an entry, given the oldest commit of each name. */
function fieldProblems(removal: Removal, found: ReadonlyMap<string, Commit | null>): string[] {
  const problems: string[] = [];
  const { added, addedProblem, kept } = removal;
  if (addedProblem !== null) problems.push(addedProblem);
  if (kept === null || kept === "") problems.push("no `kept-by:` text");
  // No written `added-by`: the oldest commit found below is the cited fact.
  if (added === null) return problems;
  for (const [name, commit] of found) {
    if (commit === null) continue;
    if (added === "none") problems.push(`added-by is none but \`${name}\` has history`);
    else if (!added.some((id) => commit.id.startsWith(id)))
      problems.push(`added-by does not hold the commit that first wrote \`${name}\``);
  }
  return problems;
}

/** The refusal or the prompt facts of one removal entry. */
async function entryResult(
  removal: Removal,
  snaps: readonly Snapshot[],
  now: () => number,
): Promise<RemovalResult> {
  const { names } = removal;
  if (names.length === 0)
    return refused(removal, ["the entry names no symbol in backticks (missing name)"], []);
  if (names.length > REMOVAL_MAX_NAMES)
    return refused(
      removal,
      [`the entry names ${names.length} things; at most ${REMOVAL_MAX_NAMES}`],
      [],
    );
  const snap = await snapshotFor(snaps, removal.entry.scope);
  if (snap === undefined)
    return refused(removal, ["the repo of the entry could not be fetched from origin"], []);
  if (typeof snap === "string") return refused(removal, [snap], []);
  const startedAt = now();
  const found = new Map<string, Commit | null>();
  const lines: string[] = [];
  for (const name of names) {
    const looked = await oldestOf(snap, name, startedAt, now);
    if ("problem" in looked) return refused(removal, [looked.problem], lines);
    found.set(name, looked.oldest);
    const text =
      looked.oldest === null ? "no commit in the history" : `oldest commit ${shown(looked.oldest)}`;
    lines.push(`- \`${name}\`: ${text}`);
  }
  const problems = fieldProblems(removal, found);
  if (problems.length > 0) return refused(removal, problems, lines);
  const cited = new Map<string, Commit>();
  for (const c of found.values()) if (c !== null) cited.set(c.id, c);
  return { refusal: null, facts: [...cited.values()].map((c) => factOf(removal.entry, c)) };
}

function factOf(entry: DecidedEntry, c: Commit): string {
  const body = c.body.replace(/\s+/g, " ");
  return `${FACT_LABEL} entry ${entry.id} cites commit ${c.id}, subject: ${c.subject}, body: ${body === "" ? "(none)" : body}`;
}

/** The fetched origin checkouts of the repos the card names, or the problem of the first that fails. */
async function snapshotsOf(
  deps: NameDeps,
  config: Config,
  home: string,
  text: string,
  project: string | undefined,
): Promise<Snapshot[] | string> {
  const targets = targetsOf(deps, config, text, project);
  if (typeof targets === "string") return targets;
  const snaps: Snapshot[] = [];
  for (const t of targets) {
    const snap = await fetched(deps, config, home, t.key, t.path);
    if (typeof snap === "string") return snap;
    snaps.push(snap);
  }
  return snaps;
}

/**
 * The removal check: each Decided entry that removes or weakens something names it in backticks
 * and cites the commit that first wrote it, found in the git history at origin, and says how the
 * protection stays. Code only: no model runs. A pass gives one prompt fact per cited commit.
 */
export async function removalCheck(
  deps: NameDeps,
  config: Config,
  home: string,
  text: string,
  project: string | undefined,
): Promise<RemovalResult> {
  const decided = parseDecided(text);
  if (!decided.ok) return { refusal: null, facts: [] };
  const removals = decided.value.flatMap((e) => removalOf(e) ?? []);
  if (removals.length === 0) return { refusal: null, facts: [] };
  const snaps = await snapshotsOf(deps, config, home, text, project);
  const first = removals[0];
  if (typeof snaps === "string" && first !== undefined) return refused(first, [snaps], []);
  if (typeof snaps === "string") return { refusal: null, facts: [] };
  const facts: string[] = [];
  for (const removal of removals) {
    const result = await entryResult(removal, snaps, () => deps.clock.now());
    if (result.refusal !== null) return result;
    facts.push(...result.facts);
  }
  return { refusal: null, facts };
}
