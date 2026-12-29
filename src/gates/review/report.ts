import { z } from "zod";
import type { DecidedEntry } from "../../core/card-sections.ts";
import {
  type CountedBudget,
  capOf,
  type FindingReplyRow,
  type FindingWaiverRow,
  type ReviewBudget,
  type ReviewVerdictRow,
} from "../../core/store.ts";
import { type PriorFinding, priorFindings } from "./lineage.ts";

type ReportFlags = {
  /** The Decided entry the finding was raised against, with evidence. */
  readonly decided_overridden: string | null;
  readonly widened_held: number;
  readonly disputed: boolean;
  readonly fix_rejected: number;
  readonly caused_by_fix: boolean;
};

type ReportReply = {
  readonly kind: "fixed" | "decided-by" | "disputed";
  readonly ref: string | null;
  readonly reason: string | null;
};

type SurvivingFinding = {
  readonly id: string;
  readonly severity: PriorFinding["severity"];
  readonly file: string;
  readonly line: number;
  readonly problem: string;
  readonly fix: string;
  readonly criterion_ref: string | null;
  readonly first_round: number;
  readonly last_round: number;
  readonly rounds_listed: number;
  readonly reply: ReportReply | null;
  readonly flags: ReportFlags;
};

type ParkedFinding = {
  readonly id: string;
  readonly severity: PriorFinding["severity"];
  readonly file: string;
  readonly line: number;
  readonly problem: string;
};

type WaivedFinding = {
  readonly id: string;
  readonly reason: string;
  readonly by: string;
  readonly at: number;
};

type Override = {
  readonly finding: string;
  readonly review: number;
  readonly decided_ref: string;
  readonly evidence: string;
};

/** One saved waiver of a finding the effective PASS marks waived: its actor and its own reason. */
type WaiverEntry = { readonly finding: string; readonly by: string; readonly reason: string };

/** One stored verdict: who reviewed, the verdict, and, for a carried PASS, the tree it came from. */
type ReviewRecord = {
  readonly id: number;
  /** The tree the verdict holds for: for a carried PASS, the destination tree. */
  readonly head_tree: string;
  readonly verdict: "PASS" | "FAIL";
  /** Who reviewed; for a carried PASS, the reviewer of the review it was carried from. */
  readonly reviewer: string | null;
  /** The source tree of a carried PASS; null for a verdict a review gave. */
  readonly carried_from_tree: string | null;
  /** The review row a carried PASS resolves to, and that review's verdict; null when not carried or unresolved. */
  readonly original_review: number | null;
  readonly original_verdict: "PASS" | "FAIL" | null;
  /** Who gave the original review, also when a waiver made its FAIL count as a PASS. */
  readonly original_reviewer: string | null;
  /**
   * Set when the row is the PASS a waiver made of a FAIL review: who waived and why. No reviewer
   * gave that PASS, so `reviewer` is null; the reviewer of the FAIL is `original_reviewer`.
   */
  readonly waiver: readonly WaiverEntry[] | null;
  /** The row that holds the waiver PASS: this row, or the earlier row a later carry copied. */
  readonly waiver_review: number | null;
};

export type CapReport = {
  readonly card: string;
  readonly reviews: number;
  readonly records: ReviewRecord[];
  readonly budget_kind: "fix-round" | "rebase-review";
  readonly cap: number;
  readonly surviving: SurvivingFinding[];
  readonly parked: ParkedFinding[];
  readonly decided: { readonly id: string; readonly decided_ref: string | null }[];
  readonly waived: WaivedFinding[];
  readonly overrides: Override[];
};

/** The fields of a stored finding that the report reads off every instance. */
const Instance = z.looseObject({
  id: z.string().min(1).optional(),
  disposition: z.string().optional(),
  decided_ref: z.string().nullable().optional(),
  evidence: z.string().nullable().optional(),
});

type Listed = {
  readonly id: string;
  readonly review: number;
  readonly rowId: number;
  readonly disposition: string;
  readonly decided_ref: string | null;
  readonly evidence: string | null;
};

/** Every instance of every own review, in review order, with the id `priorFindings` gives it. */
function instancesOf(own: readonly ReviewVerdictRow[]): Listed[] {
  return own.flatMap((row, i) =>
    z
      .array(Instance)
      .parse(JSON.parse(row.findings))
      .map((f, pos) => ({
        id: f.id ?? `FL${row.id}x${pos + 1}`,
        review: i + 1,
        rowId: row.id,
        disposition: f.disposition ?? "blocking",
        decided_ref: f.decided_ref ?? null,
        evidence: f.evidence ?? null,
      })),
  );
}

/** `FL<row>x<position>` ids first, by row then position; then `F<number>`; others last. */
function sortKey(id: string): [number, number, number] {
  const legacy = /^FL(\d+)x(\d+)$/.exec(id);
  if (legacy !== null) return [0, Number(legacy[1]), Number(legacy[2])];
  const plain = /^F(\d+)$/.exec(id);
  if (plain !== null) return [1, Number(plain[1]), 0];
  return [2, 0, 0];
}

function compareIds(a: string, b: string): number {
  const ka = sortKey(a);
  const kb = sortKey(b);
  return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2] || (a < b ? -1 : a > b ? 1 : 0);
}

const SEVERITY_RANK: Readonly<Record<string, number>> = { blocker: 0, major: 1 };

function rank(a: SurvivingFinding, b: SurvivingFinding): number {
  return (
    (SEVERITY_RANK[a.severity] ?? 2) - (SEVERITY_RANK[b.severity] ?? 2) ||
    Number(a.criterion_ref === null) - Number(b.criterion_ref === null) ||
    a.first_round - b.first_round ||
    compareIds(a.id, b.id)
  );
}

/**
 * The blocking findings that survive a card's reviews, ranked, and the parked, decided,
 * waived and overridden ones, from the stored rows. Pure: it reads nothing but its input.
 */
export function capReport(
  card: string,
  rows: readonly ReviewVerdictRow[],
  replies: readonly FindingReplyRow[],
  waivers: readonly FindingWaiverRow[],
  decided: readonly DecidedEntry[],
  budget: ReviewBudget,
  carried: readonly ReviewVerdictRow[] = [],
): CapReport {
  const own = rows.filter((r) => r.carried_from_tree === null).sort((a, b) => a.id - b.id);
  const rebased = budget.rebased_at !== null || budget.rebase_rounds_used > 0;
  const counted: CountedBudget = rebased ? "rebase" : "normal";
  const instances = instancesOf(own);
  const prior = priorFindings(own, waivers, replies, decided);
  const fixedAfter = new Map<string, number>();
  for (const r of replies) {
    if (r.kind !== "fixed") continue;
    fixedAfter.set(r.finding_id, Math.min(r.after_row, fixedAfter.get(r.finding_id) ?? Infinity));
  }
  const flagsOf = (f: PriorFinding): ReportFlags => {
    const after = fixedAfter.get(f.id);
    return {
      decided_overridden: f.decided_ref !== null && f.evidence !== null ? f.decided_ref : null,
      widened_held: f.widened_count,
      disputed: f.reply?.kind === "disputed",
      fix_rejected:
        after === undefined ? 0 : instances.filter((i) => i.id === f.id && i.rowId > after).length,
      caused_by_fix: f.caused_by_fix,
    };
  };
  const surviving = prior
    .filter(
      (f) =>
        f.status === "open" &&
        f.disposition === "blocking" &&
        (f.severity === "blocker" || f.severity === "major"),
    )
    .map(
      (f): SurvivingFinding => ({
        id: f.id,
        severity: f.severity,
        file: f.file,
        line: f.line,
        problem: f.problem,
        fix: f.fix,
        criterion_ref: f.criterion_ref,
        first_round: f.first_round,
        last_round: f.rounds.at(-1) ?? f.first_round,
        rounds_listed: f.rounds.length,
        reply: f.reply,
        flags: flagsOf(f),
      }),
    )
    .sort(rank);
  const parked = prior
    .filter((f) => f.disposition === "parked" && f.status !== "waived")
    .sort((a, b) => compareIds(a.id, b.id))
    .map((f) => ({
      id: f.id,
      severity: f.severity,
      file: f.file,
      line: f.line,
      problem: f.problem,
    }));
  const decidedList = prior
    .filter((f) => f.status === "decided")
    .sort((a, b) => compareIds(a.id, b.id))
    .map((f) => ({
      id: f.id,
      decided_ref: f.reply?.kind === "decided-by" ? f.reply.ref : f.decided_ref,
    }));
  const waived = [...waivers]
    .sort((a, b) => compareIds(a.finding_id, b.finding_id))
    .map((w) => ({ id: w.finding_id, reason: w.reason, by: w.by, at: w.at }));
  const overrides = instances.flatMap((i): Override[] =>
    i.disposition === "blocking" && i.decided_ref !== null && i.evidence !== null
      ? [{ finding: i.id, review: i.review, decided_ref: i.decided_ref, evidence: i.evidence }]
      : [],
  );
  const every = [...new Map([...rows, ...carried].map((r) => [r.id, r])).values()].sort(
    (a, b) => a.id - b.id,
  );
  /**
   * The row one carried row was copied from. A row that names its source is resolved by that id.
   * A row stored before the id was kept is resolved by what the copy leaves behind: a carry copies
   * the findings of its source verbatim, so the source is the one earlier row of the source tree
   * that holds the same findings, or the FAIL of the same base and tree just before a waiver PASS
   * of its own tree. Anything else is not guessed.
   */
  const sourceOf = (row: ReviewVerdictRow): ReviewVerdictRow | null => {
    const named = row.carried_from_id;
    if (named !== null && named !== undefined) return every.find((x) => x.id === named) ?? null;
    const earlier = every.filter((x) => x.id < row.id);
    const previous = earlier.at(-1);
    if (
      row.carried_from_tree === row.head_tree &&
      previous !== undefined &&
      previous.verdict === "FAIL" &&
      previous.base_commit === row.base_commit &&
      previous.head_tree === row.head_tree
    )
      return previous;
    const same = earlier.filter(
      (x) =>
        x.head_tree === row.carried_from_tree &&
        x.verdict === "PASS" &&
        x.findings === row.findings,
    );
    return same.length === 1 ? (same[0] ?? null) : null;
  };
  /**
   * The review a carried PASS came from, followed through any earlier carry, and the row at which
   * a waiver turned a FAIL into the PASS, when one did. Null origin: the source is not provable.
   */
  const originOf = (
    row: ReviewVerdictRow,
  ): { origin: ReviewVerdictRow | null; waiver: ReviewVerdictRow | null } => {
    let cur = row;
    for (let hops = 0; cur.carried_from_tree !== null; hops++) {
      const src = hops > every.length ? null : sourceOf(cur);
      if (src === null) return { origin: null, waiver: null };
      if (src.verdict === "FAIL") return { origin: src, waiver: cur };
      cur = src;
    }
    return { origin: cur, waiver: null };
  };
  const reviewerOf = (r: ReviewVerdictRow | null): string | null =>
    r === null || r.review_tool === null || r.review_tool === undefined
      ? null
      : [r.review_tool, r.review_model, r.review_model_version]
          .filter((x): x is string => x !== null && x !== undefined)
          .join(" ");
  /**
   * The saved waivers of the findings a PASS row marks waived, one per finding with its own actor
   * and reason (the latest one at or before the row). A carry copies the findings, so a carried
   * waiver PASS names the same waivers. Empty when none was saved.
   */
  const waiversOf = (row: ReviewVerdictRow): WaiverEntry[] => {
    const ids = z
      .array(Instance)
      .parse(JSON.parse(row.findings))
      .flatMap((f) => (f.disposition === "waived" && f.id !== undefined ? [f.id] : []));
    return [...new Set(ids)].sort(compareIds).flatMap((finding) => {
      const w = waivers
        .filter((x) => x.finding_id === finding && x.at <= row.at && x.recheck !== "removed")
        .sort((a, b) => a.at - b.at || a.id - b.id)
        .at(-1);
      return w === undefined ? [] : [{ finding, by: w.by, reason: w.reason }];
    });
  };
  /** Whether a row's findings mark any finding waived: only a waiver writes that disposition. */
  const marksWaived = (row: ReviewVerdictRow): boolean =>
    z
      .array(Instance)
      .parse(JSON.parse(row.findings))
      .some((f) => f.disposition === "waived");
  const records = every.map((r): ReviewRecord => {
    if (r.carried_from_tree === null)
      return {
        id: r.id,
        head_tree: r.head_tree,
        verdict: r.verdict,
        reviewer: reviewerOf(r),
        carried_from_tree: null,
        original_review: null,
        original_verdict: null,
        original_reviewer: null,
        waiver: null,
        waiver_review: null,
      };
    const { origin, waiver } = originOf(r);
    // A waiver PASS has a FAIL as its origin; with the origin missing, its own findings still say so.
    const waived = waiver !== null || (origin === null && marksWaived(r));
    return {
      id: r.id,
      head_tree: r.head_tree,
      verdict: r.verdict,
      reviewer: waived ? null : reviewerOf(origin),
      carried_from_tree: r.carried_from_tree,
      original_review: origin?.id ?? null,
      original_verdict: origin?.verdict ?? null,
      original_reviewer: reviewerOf(origin),
      waiver: waived ? waiversOf(r) : null,
      waiver_review: waiver?.id ?? null,
    };
  });
  return {
    card,
    reviews: own.length,
    records,
    budget_kind: rebased ? "rebase-review" : "fix-round",
    cap: capOf(counted, budget),
    surviving,
    parked,
    decided: decidedList,
    waived,
    overrides,
  };
}

const replyLine = (r: ReportReply): string =>
  `reply ${r.kind}${r.ref === null ? "" : ` ${r.ref}`}${r.reason === null ? "" : `: ${r.reason}`}`;

/** The flags that are set, then the fresh reply, on one line; empty when there are none. */
function flagsLine(f: SurvivingFinding): string {
  const parts: string[] = [];
  if (f.flags.decided_overridden !== null) {
    parts.push(`decided-overridden ${f.flags.decided_overridden}`);
  }
  if (f.flags.widened_held > 0) parts.push(`widened-held ${f.flags.widened_held}`);
  if (f.flags.disputed) parts.push("disputed");
  if (f.flags.fix_rejected > 0) parts.push(`fix-rejected ${f.flags.fix_rejected}`);
  if (f.flags.caused_by_fix) parts.push("caused-by-fix");
  if (f.reply !== null) parts.push(replyLine(f.reply));
  return parts.join(", ");
}

/** The line of a waiver PASS: each saved waiver, the failed review it replaced and the trees. */
function waiverLine(x: ReviewRecord, waiver: readonly WaiverEntry[]): string {
  const source =
    x.original_review === null
      ? "a review whose record is missing"
      : `review ${x.original_review} ${x.original_verdict}, reviewed by ${x.original_reviewer ?? "unknown"}`;
  const carried = x.carried_from_tree !== x.head_tree || (x.waiver_review ?? x.id) !== x.id;
  const from = x.waiver_review === null ? "" : ` from waived review ${x.waiver_review}`;
  const where = carried
    ? ` carried from tree ${x.carried_from_tree} to tree ${x.head_tree}${from}`
    : ` on tree ${x.head_tree}`;
  const who =
    waiver.length === 0
      ? "no saved waiver"
      : waiver.map((w) => `${w.finding} ${w.by}: ${w.reason}`).join("; ");
  return `review ${x.id} ${x.verdict} by waiver (${who}) of ${source}${where}`;
}

/** One stored verdict as a line: a waiver PASS names its waivers and failed review, a carry its trees. */
function recordLine(x: ReviewRecord): string {
  if (x.waiver !== null) return waiverLine(x, x.waiver);
  const origin =
    x.original_review === null
      ? ""
      : ` (review ${x.original_review} ${x.original_verdict ?? "unknown"})`;
  const basis =
    x.carried_from_tree === null
      ? ""
      : ` carried from tree ${x.carried_from_tree}${origin} to tree ${x.head_tree}`;
  return `review ${x.id} ${x.verdict} by ${x.reviewer ?? "unknown"}${basis}`;
}

/** The report as the lines `devd review report` prints. */
export function reportText(r: CapReport): string {
  const lines = [
    `${r.card}: ${r.reviews} reviews, ${r.budget_kind} cap ${r.cap}, ${r.surviving.length} surviving blocking finding(s)`,
  ];
  r.surviving.forEach((f, i) => {
    lines.push(`${i + 1}. ${f.id} ${f.severity} ${f.file}:${f.line} ${f.problem}`);
    const flags = flagsLine(f);
    if (flags !== "") lines.push(`   ${flags}`);
  });
  for (const x of r.records) lines.push(recordLine(x));
  for (const w of r.waived) lines.push(`${w.id} waived by ${w.by}: ${w.reason}`);
  for (const o of r.overrides) {
    lines.push(`override ${o.finding} review ${o.review} ${o.decided_ref}: ${o.evidence}`);
  }
  if (r.parked.length > 0) {
    lines.push(`parked ${r.parked.length}: ${r.parked.map((p) => p.id).join(", ")}`);
  }
  if (r.decided.length > 0) {
    const ids = r.decided.map((d) => (d.decided_ref === null ? d.id : `${d.id} ${d.decided_ref}`));
    lines.push(`decided ${r.decided.length}: ${ids.join(", ")}`);
  }
  return lines.join("\n");
}
