import { createHash } from "node:crypto";
import type { CriterionRecord } from "../core/card-criteria.ts";
import type { LandedEvents, Store } from "../core/store.ts";
import { fitFinding, PHASE_TABLE, type PhaseTable } from "./phase-table.ts";

/** The records of the criteria of a card, as stored. */
export type Records = readonly CriterionRecord[];

/**
 * The stored records of `card`; none when the card has no saved text or its criteria do not
 * validate. Only a caller that has no use for the reason reads this: a caller that must hold
 * or refuse reads `storedRecords(store.criteriaOf(card))`.
 */
export function cardRecords(store: Pick<Store, "criteriaOf">, card: string): Records {
  const stored = store.criteriaOf(card);
  return stored.status === "records" ? stored.records : [];
}

/**
 * The commands of each criterion that has a `run` field, in card order: its backticked
 * commands, in order.
 */
export function runCommands(records: Records): { n: number; commands: string[] }[] {
  return records.filter((c) => c.run.length > 0).map((c) => ({ n: c.n, commands: [...c.run] }));
}

/**
 * The acceptance criteria of a card, split by who checks them: `preMerge` holds those whose
 * kind is `pre-merge` (proved before the merge), `postMerge` those whose kind is `post-merge`
 * (checked on main at HEAD), `checked` the rest (checked on the landed commit). Each list is sorted.
 */
export function criteriaOf(records: Records): {
  checked: number[];
  preMerge: number[];
  postMerge: number[];
} {
  const pick = (f: (c: CriterionRecord) => boolean) =>
    records
      .filter(f)
      .map((c) => c.n)
      .sort((x, y) => x - y);
  return {
    checked: pick((c) => c.kind !== "pre-merge" && c.kind !== "post-merge"),
    preMerge: pick((c) => c.kind === "pre-merge"),
    postMerge: pick((c) => c.kind === "post-merge"),
  };
}

/** The numbers of the acceptance criteria of a card, all of them, sorted. */
export function criterionNumbers(records: Records): number[] {
  return records.map((c) => c.n).sort((x, y) => x - y);
}

/** The record of criterion `n`, or null. */
export function criterionBlock(records: Records, n: number): CriterionRecord | null {
  return records.find((c) => c.n === n) ?? null;
}

/** The environment class of a criterion, if any: `post-deploy` or `e2e`. */
export function classOf(c: CriterionRecord): "post-deploy" | "e2e" | null {
  return c.kind === "post-deploy" || c.kind === "e2e" ? c.kind : null;
}

/**
 * One FAIL finding line for each criterion of kind e2e or post-deploy. The caller adds them
 * only when the repo config has no `pmv_environment`: such a criterion can never be checked.
 */
export function missingEnvironmentFindings(records: Records): string[] {
  return records.flatMap((c) => {
    const name = classOf(c);
    return name === null
      ? []
      : [
          `- [high] FAIL: criterion ${c.n} is tagged [${name}] but the repo config has no pmv_environment, so it can never pass. Preserve this observation and configure pmv_environment for the required post-deploy environment.`,
        ];
  });
}

const BUILTIN_HOSTS = ["hq", "local"];

/**
 * One FAIL finding line for each criterion of kind e2e or post-deploy whose `host` is not `hq`,
 * `local` or one of `hosts`. The shape of the host and of the output is checked when the card
 * is saved.
 */
export function proofClassFindings(records: Records, hosts: readonly string[]): string[] {
  const known = new Set([...BUILTIN_HOSTS, ...hosts]);
  return records.flatMap((c) => {
    const name = classOf(c);
    if (name === null || c.host === null || known.has(c.host.toLowerCase())) return [];
    return [
      `- [high] FAIL: criterion ${c.n} is tagged [${name}] but host ${c.host} is not a valid host. Valid hosts: ${[...known].join(", ")}.`,
    ];
  });
}

/**
 * The numbers of the `e2e` or `post-deploy` criteria that name a host, sorted: any `host`
 * value but `local`. Their proof is made on that host and HQ judges it.
 */
export function namedHostCriteria(records: Records): number[] {
  return records
    .filter((c) => classOf(c) !== null && isNamedHost((c.host ?? "").toLowerCase()))
    .map((c) => c.n)
    .sort((a, b) => a - b);
}

/** True for a `host` value (lower case) that names a machine: not empty and not `local`. */
function isNamedHost(host: string): boolean {
  return host !== "" && host !== "local";
}

/**
 * The one worker of `machines` that the card's named-host criteria name, or null: an Engineer
 * there is the only one that can post their proof. HQ, a host the config does not list, and a
 * card that names two workers give null.
 */
export function cardWorkerHost(
  records: Records,
  machines: Readonly<Record<string, unknown>>,
): string | null {
  const hosts = hostsOfCriteria(records, namedHostCriteria(records)).filter((h) => h !== "hq");
  const [host] = hosts;
  return hosts.length === 1 && host !== undefined && Object.hasOwn(machines, host) ? host : null;
}

/**
 * True when a named-host criterion of the card has `host: hq` and none names a worker of
 * `machines`: the card's proof can come only from HQ, so its verifier runs there.
 */
export function cardHostsOnHq(
  records: Records,
  machines: Readonly<Record<string, unknown>>,
): boolean {
  const hosts = hostsOfCriteria(records, namedHostCriteria(records));
  return hosts.includes("hq") && !hosts.some((h) => h !== "hq" && Object.hasOwn(machines, h));
}

/** The `host` values the card gives to criteria `numbers`, lower case, without repeats. */
export function hostsOfCriteria(records: Records, numbers: readonly number[]): string[] {
  const hosts = new Set<string>();
  for (const n of numbers) {
    const host = criterionBlock(records, n)?.host?.toLowerCase();
    if (host !== undefined && host !== "") hosts.add(host);
  }
  return [...hosts];
}

/** Words that judge a result by taste instead of by an observation. */
const VAGUE_RESULT =
  /\b(?:fast|quick|quicker|smooth|smoothly|feels?|seems?|looks?|polished|nice|good|better|responsive|premium|intuitive|easy|snappy|clean)\b/i;

/**
 * One FAIL finding line for each criterion whose `assert` is only vague wording: it names a
 * judgement ("feels smooth") and no number, quoted text, code or exit status that a tool could
 * observe.
 */
export function unobservablePassFindings(records: readonly CriterionRecord[]): string[] {
  return records
    .filter((c) => VAGUE_RESULT.test(c.assert) && !/[\d`"']/.test(c.assert))
    .map(
      (c) =>
        `- [high] FAIL: criterion ${c.n} has an assert that is not observable. Say what a tool would see and what counts as pass, such as a number, an exit status or text on a page.`,
    );
}

/** Wording of a proof that needs an event the verifier does not make: another card's run, a run found by time, a wait. */
const WAIT_PATTERNS: readonly RegExp[] = [
  /\b(?:runs?|verif(?:y|ies)|jobs?)\s+(?:of|from|by)\s+(?:any|another|other)\s+card\b|\b(?:any|another|other)\s+card's\s+(?:run|verify|job)\b/i,
  /\bby\s+its\s+time\b|\bafter\s+the\s+install\s+time\b/i,
  /\b(?:waits?|sleeps?)\s+(?:for|until)\s+(?:(?:an?|the|next|another|one)\s+)*(?:\w+\s+)?(?:run|tick|poll|deploy|release|schedule|job)\b/i,
];

/**
 * One FAIL finding line for each post-deploy or e2e criterion whose `run` or `assert` makes
 * the verifier wait for an outside event. The verifier ends with no verdict then.
 */
export function waitFindings(records: readonly CriterionRecord[]): string[] {
  return records
    .filter((c) => c.kind === "post-deploy" || c.kind === "e2e")
    .filter((c) => {
      const text = [...c.run, c.assert].join("\n");
      return WAIT_PATTERNS.some((p) => p.test(text));
    })
    .map(
      (c) =>
        `- [high] FAIL: criterion ${c.n} waits for an event that the verifier does not control, such as a run of another card or a scheduled event. Produce the evidence in your own command.`,
    );
}

/**
 * One FAIL finding line for each criterion whose needs (its `host`, `repo` and `tools` fields,
 * mapped by the phase table) its kind cannot meet. Such a criterion can never pass there.
 */
export function fitFindings(
  records: Records,
  table: PhaseTable = PHASE_TABLE,
  extraCapabilities: readonly string[] = [],
): string[] {
  return records.flatMap((c) => {
    const found = fitFinding(c, table, extraCapabilities);
    return found === null ? [] : [found];
  });
}

/** The stored verdict of a criterion that has no entry or no verdict. */
export const UNANSWERED = "UNANSWERED";

/** True for a stored entry that is not a PASS. */
export const notPassed = (c: { readonly verdict: string }): boolean => c.verdict !== "PASS";

/** SHA-256 of the record of criterion `n`, every field in a fixed order; null when absent. */
export function criterionHash(records: Records, n: number): string | null {
  const c = criterionBlock(records, n);
  if (c === null) return null;
  const { kind, actor, host, repo, tools, run, output, assert } = c;
  return createHash("sha256")
    .update(JSON.stringify([n, kind, actor, host, repo, tools, run, output, assert]))
    .digest("hex");
}

/** The criteria of the card's landing at `commit` that a TL or the owner waived, with their reasons. */
export function waivedReasons(
  store: Store,
  card: string,
  commit: string,
  landed: LandedEvents = store,
): Map<number, string> {
  const waived = new Map<number, string>();
  const stored = store.criteriaOf(card);
  const records = stored.status === "records" ? stored.records : undefined;
  for (const e of landed.landedEventsOfKind(card, "pmv.waived", "pmv.unwaived")) {
    const { commit: at, criterion, reason, criterion_hash: hash } = e.data;
    if (at !== commit || typeof criterion !== "number") continue;
    if (e.kind === "pmv.unwaived") {
      waived.delete(criterion);
      continue;
    }
    if (typeof reason !== "string") continue;
    // A waiver with a hash is of that text; no stored text or another text ends it.
    if (
      typeof hash === "string" &&
      (records === undefined || criterionHash(records, criterion) !== hash)
    )
      continue;
    waived.set(criterion, reason);
  }
  return waived;
}
