import type { Criterion, DecidedEntry } from "../../core/card-sections.ts";
import type { EventSink } from "../../core/events.ts";
import type { Disposition, PriorFinding, StoredFinding } from "./lineage.ts";
import { scopeMatches } from "./lineage.ts";

export { scopeMatches };

export type SettleEvent = {
  readonly kind: string;
  readonly data: Parameters<EventSink["append"]>[1];
};

export type SettleInput = {
  readonly card: string;
  /** The review number of this call. */
  readonly round: number;
  readonly findings: readonly StoredFinding[];
  readonly decided: readonly DecidedEntry[];
  readonly criteria: readonly Criterion[];
  readonly prior: readonly PriorFinding[];
  readonly changedPaths: readonly string[];
  /** The extra files of the whole branch, also in a delta review. */
  readonly extraFiles?: readonly string[] | undefined;
  /** Set in a delta review: the lines the delta adds, per path. */
  readonly delta?: { readonly lines: ReadonlyMap<string, ReadonlySet<number>> } | null | undefined;
  /** The verdict the model gave, if any. It is only compared. */
  readonly modelVerdict?: "PASS" | "FAIL" | undefined;
};

export type Settled = {
  readonly findings: StoredFinding[];
  readonly events: SettleEvent[];
  readonly verdict: "PASS" | "FAIL";
};

type Emit = (kind: string, data: SettleEvent["data"]) => void;

type Ctx = {
  readonly card: string;
  readonly round: number;
  readonly entries: ReadonlyMap<string, DecidedEntry>;
  readonly priorById: ReadonlyMap<string, PriorFinding>;
  readonly changed: ReadonlySet<string>;
  readonly extra: ReadonlySet<string>;
  readonly hasCriteria: boolean;
  readonly deltaLines: ReadonlyMap<string, ReadonlySet<number>> | null;
  readonly emit: Emit;
};

const as = (f: StoredFinding, disposition: Disposition, decided_ref = f.decided_ref) => ({
  ...f,
  disposition,
  decided_ref,
});

/** Rule 1: a claim the code cannot support counts as false. */
function checkClaims(f: StoredFinding, c: Ctx): StoredFinding {
  const inDiff = c.changed.has(f.file) || c.extra.has(f.file);
  let out = f;
  const check = (claim: "caused_by_fix" | "unrequested_edit", honoured: boolean) => {
    if (!out[claim] || honoured) return;
    out = { ...out, [claim]: false };
    c.emit("review.claim-ignored", { card: c.card, round: c.round, finding: f.id, claim });
  };
  check("caused_by_fix", c.round >= 2 && inDiff);
  check("unrequested_edit", inDiff);
  return out;
}

/** Rule 3: a finding that repeats an id the lead waived does not block. */
function waived(f: StoredFinding, prior: PriorFinding | undefined): StoredFinding | null {
  return prior?.status === "waived" ? as(f, "waived") : null;
}

/**
 * Rule 3b: a repeat of an id the arbiter answered keeps that answer. When it did not hold, the
 * repeat is `decided`, whatever its evidence; when it held, the rules go on with the answer kept.
 */
function arbitrated(f: StoredFinding, prior: PriorFinding | undefined): StoredFinding {
  return prior?.arbiter === undefined ? f : { ...f, arbiter: prior.arbiter };
}

const decidedEvent = (c: Ctx, f: StoredFinding, ref: string, overridden: boolean) =>
  c.emit("review.finding-decided", {
    card: c.card,
    round: c.round,
    finding: f.id,
    decided_ref: ref,
    overridden,
  });

const refIgnored = (c: Ctx, f: StoredFinding, ref: string) =>
  c.emit("review.decided-ref-ignored", {
    card: c.card,
    round: c.round,
    finding: f.id,
    decided_ref: ref,
  });

const covers = (c: Ctx, ref: string | null, file: string): boolean => {
  const entry = ref === null ? undefined : c.entries.get(ref);
  return entry !== undefined && scopeMatches(entry.scope, file);
};

/** Rule 4: a finding that cites a decided entry. `done` is null when the rules go on. */
function decide(
  f: StoredFinding,
  prior: PriorFinding | undefined,
  c: Ctx,
): { f: StoredFinding; done: StoredFinding | null } {
  const ref = f.decided_ref;
  if (ref === null) return { f, done: null };
  if (!covers(c, ref, f.file)) {
    refIgnored(c, f, ref);
    return { f: { ...f, decided_ref: null }, done: null };
  }
  const evidence =
    prior?.reply?.kind === "decided-by" && prior.reply.ref === ref
      ? newEvidence(f, prior)
      : f.evidence !== null;
  decidedEvent(c, f, ref, evidence);
  return { f, done: as(f, evidence ? "blocking" : "decided") };
}

/** Evidence the Engineer's reply already covered is not new. */
const newEvidence = (f: StoredFinding, prior: PriorFinding): boolean =>
  f.evidence !== null && f.evidence !== prior.reply_evidence;

/** Rule 5: a repeated finding keeps the state its id was given, unless it brings evidence. */
function inherit(f: StoredFinding, prior: PriorFinding | undefined, c: Ctx): StoredFinding | null {
  if (prior === undefined) return null;
  const replied = prior.reply?.kind === "decided-by" ? prior.reply.ref : null;
  if (replied !== null && covers(c, replied, f.file)) {
    const evidence = newEvidence(f, prior);
    decidedEvent(c, f, replied, evidence);
    return as(f, evidence ? "blocking" : "decided", replied);
  }
  const evidence = f.evidence !== null;
  if (prior.disposition === "parked") return as(f, evidence ? "blocking" : "parked");
  if (prior.disposition !== "decided") return null;
  const ref = prior.decided_ref;
  if (ref !== null && covers(c, ref, f.file)) {
    decidedEvent(c, f, ref, evidence);
    return as(f, evidence ? "blocking" : "decided", ref);
  }
  if (ref !== null) refIgnored(c, f, ref);
  return null;
}

/** A blocker or major finding that says an extra file is not needed: no rule parks it. */
const unneededExtra = (f: StoredFinding, c: Ctx): boolean =>
  f.unrequested_edit && f.severity !== "minor" && c.extra.has(f.file);

/** In a delta review, a new finding with no place on a delta line is parked. */
function outsideDelta(f: StoredFinding, c: Ctx): StoredFinding | null {
  if (c.deltaLines === null || f.prior_ref !== null || unneededExtra(f, c)) return null;
  const inside = [{ file: f.file, line: f.line }, ...f.also].some((p) =>
    c.deltaLines?.get(p.file)?.has(p.line),
  );
  if (inside) return null;
  c.emit("review.finding-outside-delta", { card: c.card, round: c.round, finding: f.id });
  return as(f, "parked");
}

/** Rule 6: a new blocker or major that breaks no criterion is parked. */
function park(f: StoredFinding, c: Ctx): StoredFinding | null {
  const unreferenced =
    f.prior_ref === null && f.criterion_ref === null && !f.caused_by_fix && !f.unrequested_edit;
  if (!unreferenced || f.severity === "minor") return null;
  if (!c.hasCriteria) return null;
  c.emit("review.finding-parked", { card: c.card, round: c.round, finding: f.id });
  return as(f, "parked");
}

/** The review number from which a new finding no longer blocks. */
const SCOPE_FREEZE_ROUND = 3;

/**
 * Rule 7: from review SCOPE_FREEZE_ROUND on, a blocking finding that is new, or repeats a parked
 * id, is parked unless a fix caused it. A repeat of a blocking or decided id is not touched.
 */
function freeze(f: StoredFinding, prior: PriorFinding | undefined, c: Ctx): StoredFinding {
  if (f.disposition !== "blocking" || c.round < SCOPE_FREEZE_ROUND || f.caused_by_fix) return f;
  if (unneededExtra(f, c)) return f;
  if (f.prior_ref !== null && prior?.disposition !== "parked") return f;
  c.emit("review.finding-parked", {
    card: c.card,
    round: c.round,
    finding: f.id,
    rule: "scope-freeze",
  });
  return as(f, "parked");
}

/** Rules 3 to 6 on one finding whose claims rule 1 checked. */
function settleOne(claimed: StoredFinding, prior: PriorFinding | undefined, c: Ctx): StoredFinding {
  const lead = waived(claimed, prior);
  if (lead !== null) return lead;
  const marked = arbitrated(claimed, prior);
  if (marked.arbiter?.holds === false) return as(marked, "decided");
  const wasCited = marked.decided_ref !== null;
  const decided = decide(marked, prior, c);
  if (decided.done !== null) return decided.done;
  const f = decided.f;
  const inherited = wasCited ? null : inherit(f, prior, c);
  if (inherited !== null) return inherited;
  return outsideDelta(f, c) ?? park(f, c) ?? as(f, "blocking");
}

/** FAIL when a blocker or major finding is blocking, else PASS. */
export const verdictOf = (findings: readonly StoredFinding[]): "PASS" | "FAIL" =>
  findings.some((f) => f.severity !== "minor" && f.disposition === "blocking") ? "FAIL" : "PASS";

/** Decides what each finding is, from rules in code, and computes the verdict from them. */
export function settle(input: SettleInput): Settled {
  const events: SettleEvent[] = [];
  const c: Ctx = {
    card: input.card,
    round: input.round,
    entries: new Map(input.decided.map((d) => [d.id, d])),
    priorById: new Map(input.prior.map((p) => [p.id, p])),
    changed: new Set(input.changedPaths),
    extra: new Set(input.extraFiles ?? []),
    hasCriteria: input.criteria.length > 0,
    deltaLines: input.delta?.lines ?? null,
    emit: (kind, data) => events.push({ kind, data }),
  };
  if (!c.hasCriteria) c.emit("review.no-criteria", { card: input.card, round: input.round });
  const findings = input.findings.map((orig): StoredFinding => {
    const claimed = checkClaims(orig, c);
    const prior = claimed.prior_ref === null ? undefined : c.priorById.get(claimed.prior_ref);
    return freeze(settleOne(claimed, prior, c), prior, c);
  });
  const verdict = verdictOf(findings);
  if (input.modelVerdict !== undefined && input.modelVerdict !== verdict) {
    c.emit("review.verdict-differs", {
      card: input.card,
      round: input.round,
      model: input.modelVerdict,
      computed: verdict,
    });
  }
  return { findings, events, verdict };
}
