import { z } from "zod";
import { type DecidedEntry, scopeParts } from "../../core/card-sections.ts";
import type { FindingReplyRow, FindingWaiverRow, ReviewVerdictRow } from "../../core/store.ts";
import { Finding } from "./verdict.ts";

function partMatches(scope: string, file: string): boolean {
  if (scope === "") return false;
  if (scope === "any") return true;
  const dir = scope.replace(/\/+$/, "");
  const last = dir.slice(dir.lastIndexOf("/") + 1);
  if (dir !== "" && !/[*?[{]/.test(dir) && !last.includes(".")) return file.startsWith(`${dir}/`);
  return new Bun.Glob(scope).match(file);
}

/**
 * True when one part of `scope` is `any`, a directory that holds `file`, or a glob that
 * matches `file`. A scope is one part or a comma list of parts. A part with no glob
 * character and no extension in its last segment is a directory; a trailing `/` is dropped
 * first.
 */
export function scopeMatches(scope: string, file: string): boolean {
  return scopeParts(scope).some((part) => partMatches(part, file));
}

export type Disposition = "blocking" | "decided" | "widened" | "parked" | "waived";

type Place = { readonly file: string; readonly line: number };

/**
 * The outside verdict on a disputed finding. `holds` false closes the id; true keeps it
 * blocking and refuses a further `disputed` reply. `round` is the review number of the call.
 */
export const ArbiterMark = z.strictObject({
  holds: z.boolean(),
  reason: z.string().min(1).max(500),
  model: z.string().min(1),
  round: z.number().int().positive(),
});
export type ArbiterMark = z.infer<typeof ArbiterMark>;

/** A finding as stored: the model's answer plus the id and the disposition that code gave it. */
export type StoredFinding = Finding & {
  readonly id: string;
  readonly disposition: Disposition;
  /** Set once the arbiter answered on this id; re-raises copy it. */
  readonly arbiter?: ArbiterMark | undefined;
};

type FindingStatus = "open" | "fixed" | "decided" | "withdrawn" | "parked" | "waived";

/** The Engineer's latest answer to a finding, as the review sees it. */
type FindingReply = {
  readonly kind: FindingReplyRow["kind"];
  readonly ref: string | null;
  readonly reason: string | null;
};

/** One finding id over all the card's reviews. The fields are those of its latest instance. */
export type PriorFinding = StoredFinding & {
  readonly status: FindingStatus;
  /** Review numbers, counted from 1 over the card's rows. */
  readonly first_round: number;
  readonly rounds: readonly number[];
  readonly row_id: number;
  /** The places of the id's first instance: its primary place, then `also`. */
  readonly first_places: readonly Place[];
  /** How many instances of the id were held as widened. */
  readonly widened_count: number;
  /** The lead's waiver of this id, or null. */
  readonly waiver: { readonly reason: string; readonly by: string; readonly at: number } | null;
  /** The id's latest reply, when it was made after the review that last listed the id. */
  readonly reply: FindingReply | null;
  /** The evidence the id carried when its decided-by reply was made. Absent: none was known. */
  readonly reply_evidence?: string | null;
};

/** A finding in a row written before the new fields: the five old fields only. */
const LegacyFinding = Finding.pick({
  severity: true,
  file: true,
  line: true,
  problem: true,
  fix: true,
}).extend({
  id: z.string().min(1).optional(),
  criterion_ref: Finding.shape.criterion_ref.optional(),
  decided_ref: Finding.shape.decided_ref.optional(),
  prior_ref: Finding.shape.prior_ref.optional(),
  caused_by_fix: z.boolean().optional(),
  unrequested_edit: z.boolean().optional(),
  evidence: Finding.shape.evidence.optional(),
  also: Finding.shape.also.optional(),
  disposition: z.enum(["blocking", "decided", "widened", "parked", "waived"]).optional(),
  arbiter: ArbiterMark.optional(),
});

/** Reads a row's stored findings; an old finding gets null/false/[]/blocking and the id `FL<row>x<n>`. */
function readRow(row: ReviewVerdictRow): StoredFinding[] {
  return z
    .array(LegacyFinding)
    .parse(JSON.parse(row.findings))
    .map((f, i) => ({
      ...f,
      id: f.id ?? `FL${row.id}x${i + 1}`,
      criterion_ref: f.criterion_ref ?? null,
      decided_ref: f.decided_ref ?? null,
      prior_ref: f.prior_ref ?? null,
      caused_by_fix: f.caused_by_fix ?? false,
      unrequested_edit: f.unrequested_edit ?? false,
      evidence: f.evidence ?? null,
      also: f.also ?? [],
      disposition: f.disposition ?? "blocking",
    }));
}

const placesOf = (f: Pick<Finding, "file" | "line" | "also">): Place[] => [
  { file: f.file, line: f.line },
  ...f.also,
];

/**
 * The reply a finding takes into account: the latest one. Any kind but `decided-by` must be
 * fresh (made after the review that last listed the finding). A `decided-by` reply has no
 * freshness rule: it counts while its entry still exists and its scope matches the file.
 * Otherwise null.
 */
function appliedReply(
  r: FindingReplyRow | undefined,
  f: { readonly file: string },
  instanceRow: number,
  entries: ReadonlyMap<string, DecidedEntry>,
): FindingReply | null {
  if (r === undefined) return null;
  // A decided-by reply stays applied in every later round while its entry covers the file.
  if (r.kind !== "decided-by" && r.after_row < instanceRow) return null;
  if (r.kind === "decided-by") {
    const entry = r.ref === null ? undefined : entries.get(r.ref);
    if (entry === undefined || !scopeMatches(entry.scope, f.file)) return null;
  }
  return { kind: r.kind, ref: r.ref, reason: r.reason };
}

/**
 * The state of an id with an applied decided-by reply. Evidence that the reply already covered
 * is not new. Evidence that changed after the reply reopens the id, and then a later review that
 * omits the id withdraws it, as for any open id.
 */
function decidedByState(
  f: PriorFinding,
  r: FindingReplyRow | undefined,
  history: readonly { readonly row: number; readonly evidence: string | null }[],
  latestRow: number | undefined,
): { status: FindingStatus; reply_evidence: string | null } {
  const made = r?.after_row ?? 0;
  const reply_evidence = history.filter((h) => h.row <= made).at(-1)?.evidence ?? null;
  const otherEntry = f.decided_ref !== null && f.decided_ref !== r?.ref;
  const changed = otherEntry || (f.evidence !== null && f.evidence !== reply_evidence);
  if (!changed || f.disposition !== "blocking" || made >= f.row_id) {
    return { status: "decided", reply_evidence };
  }
  return { status: f.row_id === latestRow ? "open" : "withdrawn", reply_evidence };
}

/**
 * Every finding of the card's own rows, collapsed by id. The fields are those of the
 * latest instance that was not held as widened; a widened instance only counts in
 * `widened_count` and keeps the id present in its row. A waived id has status `waived`,
 * which wins over every other status and over every reply. A reply is fresh when its
 * `after_row` is at least the row id of the id's latest instance that was not held as
 * widened; only a fresh reply counts. `fixed` gives status `fixed`; `decided-by` gives
 * `decided` when its entry is in `decided` and its scope matches the finding's file, else
 * it is not applied; `disputed` is attached and changes no status.
 */
export function priorFindings(
  rows: readonly ReviewVerdictRow[],
  waivers: readonly FindingWaiverRow[] = [],
  replies: readonly FindingReplyRow[] = [],
  decided: readonly DecidedEntry[] = [],
): PriorFinding[] {
  const waiverOf = new Map(waivers.map((w) => [w.finding_id, w]));
  const entries = new Map(decided.map((d) => [d.id, d]));
  const replyOf = new Map<string, FindingReplyRow>();
  for (const r of [...replies].sort((a, b) => a.id - b.id)) replyOf.set(r.finding_id, r);
  const instanceRow = new Map<string, number>();
  const evidenceOf = new Map<string, { row: number; evidence: string | null }[]>();
  const own = rows.filter((r) => r.carried_from_tree === null).sort((a, b) => a.id - b.id);
  const byId = new Map<string, PriorFinding>();
  own.forEach((row, i) => {
    const review = i + 1;
    for (const f of readRow(row)) {
      const before = byId.get(f.id);
      if (before !== undefined && f.disposition === "widened") {
        byId.set(f.id, { ...before, row_id: row.id, widened_count: before.widened_count + 1 });
        continue;
      }
      instanceRow.set(f.id, row.id);
      evidenceOf.set(f.id, [
        ...(evidenceOf.get(f.id) ?? []),
        { row: row.id, evidence: f.evidence },
      ]);
      byId.set(f.id, {
        ...f,
        status: "withdrawn",
        first_round: before?.first_round ?? review,
        rounds: [...(before?.rounds ?? []), review],
        row_id: row.id,
        first_places: before?.first_places ?? placesOf(f),
        widened_count: before?.widened_count ?? 0,
        waiver: null,
        reply: null,
      });
    }
  });
  const latest = own.at(-1);
  return [...byId.values()].map((f): PriorFinding => {
    const w = waiverOf.get(f.id);
    if (w !== undefined) {
      return { ...f, status: "waived", waiver: { reason: w.reason, by: w.by, at: w.at } };
    }
    const reply = appliedReply(replyOf.get(f.id), f, instanceRow.get(f.id) ?? 0, entries);
    if (reply?.kind === "fixed") return { ...f, status: "fixed", reply };
    if (reply?.kind === "decided-by") {
      const state = decidedByState(f, replyOf.get(f.id), evidenceOf.get(f.id) ?? [], latest?.id);
      return { ...f, ...state, reply };
    }
    const attached = reply;
    if (f.disposition === "decided") return { ...f, status: "decided", reply: attached };
    if (f.disposition === "parked") return { ...f, status: "parked", reply: attached };
    const status = latest !== undefined && f.row_id === latest.id ? "open" : "withdrawn";
    return { ...f, status, reply: attached };
  });
}

/** The files an open, fixed or parked prior finding cites: its `file` and each `also` file. */
export function citedFiles(prior: readonly PriorFinding[]): string[] {
  return prior
    .filter((f) => f.status === "open" || f.status === "fixed" || f.status === "parked")
    .flatMap((f) => [f.file, ...f.also.map((a) => a.file)]);
}

export type NormalizeContext = {
  readonly card: string;
  readonly criteria: readonly string[];
  readonly decided: readonly string[];
  readonly prior: readonly { readonly id: string }[];
  readonly round: number;
};

export type LineageEvent = {
  readonly kind: "review.ref-dropped";
  readonly data: {
    readonly card: string;
    readonly round: number;
    readonly field: string;
    readonly value: string;
  };
};

/**
 * Gives each finding its id and drops refs that name nothing. The first finding that cites an
 * earlier finding takes its id. A later one with the same `prior_ref` keeps the ref, so it is
 * settled the same way, and gets a new id.
 */
export function normalizeAnswer(
  findings: readonly Finding[],
  ctx: NormalizeContext,
): { findings: StoredFinding[]; events: LineageEvent[] } {
  const events: LineageEvent[] = [];
  const priorIds = new Set(ctx.prior.map((p) => p.id));
  const used = new Set<string>();
  let next = 1 + Math.max(0, ...ctx.prior.map((p) => Number(/^F(\d+)$/.exec(p.id)?.[1] ?? 0)));
  const out: StoredFinding[] = [];
  for (const f of findings) {
    const keep = (field: "criterion_ref" | "decided_ref" | "prior_ref", known: Set<string>) => {
      const value = f[field];
      if (value === null || known.has(value)) return value;
      events.push({
        kind: "review.ref-dropped",
        data: { card: ctx.card, round: ctx.round, field, value },
      });
      return null;
    };
    const criterion_ref = keep("criterion_ref", new Set(ctx.criteria));
    const decided_ref = keep("decided_ref", new Set(ctx.decided));
    const prior_ref = keep("prior_ref", priorIds);
    const id = prior_ref !== null && !used.has(prior_ref) ? prior_ref : `F${next++}`;
    used.add(id);
    out.push({ ...f, criterion_ref, decided_ref, prior_ref, id, disposition: "blocking" });
  }
  return { findings: out, events };
}
