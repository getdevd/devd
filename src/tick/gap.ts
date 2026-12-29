import { z } from "zod";
import { type Config, fixProjectOf } from "../core/config.ts";
import {
  answerLine,
  causeEvents,
  costText,
  currentBlockers,
  finishedAt,
  gapKey,
  PATTERN_KIND,
  recommendation,
} from "../core/gap.ts";
import { cardFinished } from "../core/owner-need.ts";
import { inQuietHours } from "../core/quiet-hours.ts";
import type { GapRow, Store } from "../core/store.ts";
import { shapeCost } from "../metrics/patterns.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const CHECK_MS = 48 * HOUR_MS;
const MAX_PER_DAY = 3;
const MAX_CHARS = 600;
const TITLE_CHARS = 80;
const FINDING_CHECK_MS = 7 * DAY_MS;
const FINDING_WATCH_MS = 14 * DAY_MS;

/** Reads the count and the costs of one shape id in a window; `shapeCost` of the patterns. */
export type ShapeReader = (id: string, from: number, to: number) => ReturnType<typeof shapeCost>;

/** The newest change of a gap with this kind of change and a matching detail field. */
function approvals(store: Store, gap: GapRow) {
  return store
    .gapChanges(gap.id)
    .filter((c) => c.change === "answer" && c.detail.answer === "approve");
}

/** The fix card stored for an approval, or undefined. */
export function fixCardOf(store: Store, gap: GapRow, approval: number): string | undefined {
  const c = store
    .gapChanges(gap.id)
    .findLast((x) => x.change === "fix-card" && x.detail.approval === approval);
  return typeof c?.detail.card === "string" ? c.detail.card : undefined;
}

/** The cards the owner approved the fix for: those recorded with the approval, else the gap's. */
function approvalCards(g: GapRow, approval: { detail: Record<string, unknown> } | undefined) {
  const cards = approval?.detail.cards;
  return Array.isArray(cards) ? cards.filter((c): c is string => typeof c === "string") : g.cards;
}

/**
 * Moves an approved gap to fix-landed, then to fixed or reopened, from what the records show.
 * The fix lands when its card reached Done; the checks count from that recorded time. Only the
 * cards of the approval can show that the fix worked. A fixed gap reopens only when the cause is
 * recorded again after the fix on 2 or more cards.
 */
function settle(store: Store, config: Config, g: GapRow, now: number, read: ShapeReader): GapRow {
  const approval = approvals(store, g).at(-1);
  let cur = g;
  if (cur.state === "approved") {
    const card = approval === undefined ? undefined : fixCardOf(store, g, approval.id);
    const at = card === undefined ? undefined : finishedAt(store, config, g.project, card);
    if (card !== undefined && at === undefined) store.appendEvent("gap.fix-open", { card });
    // A card that was Done before this approval is an old result, not this fix.
    if (card === undefined || at === undefined || approval === undefined || at <= approval.at)
      return g;
    store.addGapChange(g.id, "check", "devd", { result: "fix-landed", card });
    cur = { ...cur, state: "fix-landed", landed_at: Math.min(at, now) };
  }
  if ((cur.state !== "fix-landed" && cur.state !== "fixed") || cur.landed_at === null) return cur;
  if (cur.cause_kind === PATTERN_KIND) return checkFinding(store, cur, now, read);
  return checkFix(store, cur, approvalCards(g, approval), now);
}

/** The result of a landed fix: fixed, reopened, or still waiting. */
function checkFix(store: Store, cur: GapRow, own: readonly string[], now: number): GapRow {
  const since = cur.landed_at ?? now;
  const events = causeEvents(store, cur, own);
  const again = new Set(events.added.filter((e) => e.at > since).map((e) => e.card));
  const reopen = (): GapRow => {
    store.addGapChange(cur.id, "check", "devd", { result: "reopened", again: [...again] });
    return { ...cur, state: "reopened", waiting_at: now };
  };
  if (cur.state === "fixed") return again.size >= 2 ? reopen() : cur;
  if (events.met.some((e) => e.at > since) || events.passed.some((e) => e.at > since)) {
    store.addGapChange(cur.id, "check", "devd", { result: "fixed" });
    return { ...cur, state: "fixed" };
  }
  return again.size >= 2 || now - since >= CHECK_MS ? reopen() : cur;
}

/** The cost of the shapes of a finding in a window, per unit, as the finding stored it at filing. */
function windowCost(
  g: GapRow,
  from: number,
  to: number,
  read: ShapeReader,
): Record<string, number> {
  const total: Record<string, number> = {};
  for (const id of g.finding?.shapes ?? []) {
    const r = read(id, from, to);
    total.rows = (total.rows ?? 0) + r.count;
    for (const [unit, cost] of Object.entries(r.costs))
      if (typeof cost === "number") total[unit] = (total[unit] ?? 0) + cost;
  }
  return total;
}

/**
 * The result of the fix of a finding: 7 days after it landed, `fixed` when every unit of its
 * cost at filing is at or below half in those 7 days, else `reopened`; a fixed finding reopens
 * when the cost of the last 7 days goes above the cost at filing within 14 days of landing.
 */
function checkFinding(store: Store, cur: GapRow, now: number, read: ShapeReader): GapRow {
  const was = cur.finding?.cost ?? {};
  const landed = cur.landed_at ?? now;
  const reopen = (after: Record<string, number>): GapRow => {
    store.addGapChange(cur.id, "check", "devd", {
      result: "reopened",
      before: was,
      after,
    });
    return { ...cur, state: "reopened", waiting_at: now };
  };
  if (cur.state === "fix-landed") {
    if (now - landed < FINDING_CHECK_MS) return cur;
    const after = windowCost(cur, landed, landed + FINDING_CHECK_MS, read);
    if (!Object.entries(was).every(([u, n]) => (after[u] ?? 0) <= n / 2)) return reopen(after);
    store.addGapChange(cur.id, "check", "devd", { result: "fixed", before: was, after });
    return { ...cur, state: "fixed" };
  }
  if (now - landed > FINDING_WATCH_MS) return cur;
  const after = windowCost(cur, now - FINDING_CHECK_MS, now, read);
  return Object.entries(was).some(([u, n]) => (after[u] ?? 0) > n) ? reopen(after) : cur;
}

/** The last sentence of a gap report: the answer line for kinds with no fixed fix, else the recommendation. */
function endLine(g: GapRow): string {
  return ["deploy", "spend", "decision"].includes(g.cause_kind)
    ? answerLine("gap", g.id)
    : recommendation(g.cause_kind, g.resource);
}

const title = (store: Store, card: string, chars: number): string =>
  (store.latestCardText(card)?.title ?? card).replace(/\s+/g, " ").trim().slice(0, chars);

/** The report of a gap: id, kind, resource, count, 2 titles, the oldest wait and one recommendation. */
function reportText(
  store: Store,
  g: GapRow,
  blocked: readonly { card: string; since: number }[],
  now: number,
): string {
  const hours = Math.floor((now - (blocked[0]?.since ?? now)) / HOUR_MS);
  const lead = g.state === "reopened" ? "The fix did not work. " : "";
  const build = (chars: number): string => {
    const titles = blocked
      .slice(0, 2)
      .map((b) => `"${title(store, b.card, chars)}"`)
      .join(" and ");
    return `${lead}Gap ${g.id}: ${g.cause_kind} ${g.resource} blocks ${blocked.length} cards, such as ${titles}. The oldest has waited ${hours} hours. ${endLine(g)}`;
  };
  // The titles are the only free text: they shrink until every required field fits.
  for (let chars = TITLE_CHARS; chars > 0; chars -= 10) {
    const text = build(chars);
    if (text.length <= MAX_CHARS) return text;
  }
  return build(0).slice(0, MAX_CHARS);
}

type Groups = ReturnType<typeof currentBlockers>;

/** The states in which a gap that doubled gets a new report. */
const ANSWERED_STATES: ReadonlySet<string> = new Set([
  "reported",
  "declined",
  "approved",
  "fix-landed",
]);

/** The states that a report keeps: the active approval, fix and reopening stay as they are. */
const KEPT_STATES: ReadonlySet<string> = new Set(["reopened", "approved", "fix-landed"]);

/** The states whose cards and report leave out the cards that are finished. */
const OPEN_VIEW_STATES: ReadonlySet<string> = new Set(["open", "reported", "declined", "reopened"]);

/** The groups without the cards that are Done or Canceled, and the groups that are left with none. */
function unfinishedGroups(store: Store, config: Config, groups: Groups): Groups {
  const out: Groups = new Map();
  for (const [key, blocked] of groups) {
    const project = key.split("\n")[0] ?? "";
    out.set(
      key,
      blocked.filter((b) => !cardFinished(store, config, b.card, project === "" ? null : project)),
    );
  }
  return out;
}

/** True when the gap was reopened and no report was sent since. */
function reopenUnreported(store: Store, g: GapRow): boolean {
  const changes = store.gapChanges(g.id);
  const at = changes.findLastIndex((c) => c.change === "check" && c.detail.result === "reopened");
  return at >= 0 && !changes.slice(at + 1).some((c) => c.change === "report");
}

/**
 * The waiting flag of a gap: a report is due when the gap is new, when it grew to twice the
 * count at the last report, or when it was reopened and not yet reported. A gap with fewer than
 * 2 blockers, or one that no longer holds twice the count, drops its waiting report.
 */
function waitingAfter(
  store: Store,
  g: GapRow,
  n: number,
  now: number,
): Pick<GapRow, "state" | "count_at_report" | "waiting_at"> {
  const { state, count_at_report: count, waiting_at: waiting } = g;
  const keep = { state, count_at_report: count };
  if (n < 2) return { ...keep, waiting_at: null };
  const due =
    state === "open" ||
    (state === "reopened" && (reopenUnreported(store, g) || n >= 2 * count)) ||
    (ANSWERED_STATES.has(state) && n >= 2 * count);
  return { ...keep, waiting_at: due ? (waiting ?? now) : null };
}

/** Settles each known gap, refreshes its cards and marks the report that is due. */
function refresh(
  store: Store,
  config: Config,
  all: Groups,
  groups: Groups,
  now: number,
  read: ShapeReader,
): void {
  for (const row of store.listGaps()) {
    const settled = settle(store, config, row, now, read);
    if (row.cause_kind === PATTERN_KIND) {
      // No blocker group holds a finding: its cards and its waiting report stay as stored.
      if (JSON.stringify(settled) !== JSON.stringify(row)) store.saveGap(settled);
      continue;
    }
    // A gap that is still open to the owner ignores finished cards; a gap with an approval,
    // a landed fix or a fixed fix keeps them, since its fix checks may need the stored cards.
    const view = OPEN_VIEW_STATES.has(settled.state) ? groups : all;
    const blocked = view.get(gapKey(row.project, row.cause_kind, row.resource)) ?? [];
    const g = {
      ...settled,
      ...waitingAfter(store, settled, blocked.length, now),
      cards: blocked.map((b) => b.card),
    };
    if (JSON.stringify(g) !== JSON.stringify(row)) store.saveGap(g);
  }
}

/** Opens a gap row for each group of 2 or more cards that has none. */
function openNew(store: Store, groups: Groups, now: number): void {
  const known = new Set(store.listGaps().map((g) => gapKey(g.project, g.cause_kind, g.resource)));
  for (const [key, blocked] of groups) {
    if (known.has(key) || blocked.length < 2) continue;
    const [project = "", kind = "", resource = ""] = key.split("\n");
    store.saveGap({
      project,
      cause_kind: kind,
      resource,
      state: "open",
      cards: blocked.map((b) => b.card),
      count_at_report: 0,
      waiting_at: now,
      landed_at: null,
    });
  }
}

const Numbers = z.record(z.string(), z.number());

/** The text of a finding in the ask to the owner. */
function findingText(g: GapRow, store: Store): string {
  const f = g.finding;
  if (f === null) return "";
  if (g.state !== "reopened")
    return `Finding ${g.id}: ${f.cause}. Loss in 7 days: ${costText(f.cost)}. Proposed fix: ${f.fix}. ${answerLine("finding", g.id)}`;
  const check = store
    .gapChanges(g.id)
    .findLast((c) => c.change === "check" && c.detail.result === "reopened");
  const after = Numbers.safeParse(check?.detail.after);
  return `The fix of finding ${g.id} did not work: ${f.cause}. Loss at filing: ${costText(f.cost)}. Loss in 7 days after the fix: ${costText(after.success ? after.data : {})}. Proposed fix was: ${f.fix}. ${answerLine("finding", g.id)}`;
}

/** One report to send: a gap, or all the waiting findings in one ask. */
type Unit = { readonly at: number; readonly gaps: readonly GapRow[] };

/** The reports that wait, oldest first, up to the free slots of the day. */
function dueUnits(store: Store, config: Config, now: number): Unit[] {
  const sent = new Set(
    store
      .gapChanges()
      .filter((c) => c.change === "report" && c.at > now - DAY_MS)
      .map((c) => c.detail.message ?? `change ${c.id}`),
  );
  const waiting = store
    .listGaps()
    .filter((g) => g.waiting_at !== null)
    .sort((a, b) => (a.waiting_at ?? 0) - (b.waiting_at ?? 0) || a.id - b.id);
  const running = new Set(store.liveSessions().map((x) => x.name));
  // While the slow loop solves findings, a new finding goes to a filed card, not to the owner.
  const solving = config.retro?.enabled === true && fixProjectOf(config) !== undefined;
  // A finding waits until the retro run that stored it has ended, so one run sends one ask.
  const findings = waiting.filter(
    (g) =>
      g.cause_kind === PATTERN_KIND &&
      !running.has(g.finding?.run ?? "") &&
      (!solving || g.state === "reopened"),
  );
  const units: Unit[] = waiting
    .filter((g) => g.cause_kind !== PATTERN_KIND)
    .map((g) => ({ at: g.waiting_at ?? 0, gaps: [g] }));
  if (findings.length > 0) units.push({ at: findings[0]?.waiting_at ?? 0, gaps: findings });
  return units.sort((a, b) => a.at - b.at).slice(0, Math.max(0, MAX_PER_DAY - sent.size));
}

/** Sends one report and stores its changes. */
function sendUnit(store: Store, groups: Groups, unit: Unit, now: number): void {
  const [first] = unit.gaps;
  if (first === undefined) return;
  const blocked = groups.get(gapKey(first.project, first.cause_kind, first.resource)) ?? [];
  const isFinding = first.cause_kind === PATTERN_KIND;
  const gapKind = first.state === "reopened" ? "gap-reopened" : "gap-reported";
  const message = store.addDevdMessage({
    kind: isFinding ? "finding-reported" : gapKind,
    type: isFinding ? "ask" : "message",
    from: "tick",
    to: "owner",
    text: isFinding
      ? unit.gaps.map((g) => findingText(g, store)).join("\n")
      : reportText(store, first, blocked, now),
  });
  const count = isFinding ? 0 : blocked.length;
  for (const g of unit.gaps) {
    store.addGapChange(g.id, "report", "devd", { message, count });
    store.saveGap({
      ...g,
      state: KEPT_STATES.has(g.state) ? g.state : "reported",
      count_at_report: count,
      waiting_at: null,
    });
  }
}

/**
 * Sends the waiting reports, oldest first, up to the daily limit. All waiting findings go in one
 * ask that counts as one report. Returns the gap ids.
 */
function sendDue(store: Store, config: Config, groups: Groups, now: number): number[] {
  const units = dueUnits(store, config, now);
  for (const unit of units) sendUnit(store, groups, unit, now);
  return units.flatMap((u) => u.gaps.map((g) => g.id));
}

/**
 * The hourly gap step. It settles fix checks, groups the current blockers into gaps, marks the
 * reports that are due, and sends the waiting ones oldest first: at most 3 a day, none in quiet
 * hours. It uses no model. Returns the ids of the gaps it reported.
 */
export function gapStep(
  store: Store,
  config: Config,
  now: number,
  read: ShapeReader = (id, from, to) => shapeCost(store, id, from, to),
): number[] {
  const last = store.eventsOfKind("gap.step").at(-1);
  if (last !== undefined && now - last.at < HOUR_MS) return [];
  return store.atomically(() => {
    store.appendEvent("gap.step", {});
    const all = currentBlockers(store);
    const groups = unfinishedGroups(store, config, all);
    refresh(store, config, all, groups, now, read);
    openNew(store, groups, now);
    return inQuietHours(config, now) ? [] : sendDue(store, config, groups, now);
  });
}

/** The reports that have waited 48 hours for an answer and were not named yet, one per report. */
function unansweredReports(
  store: Store,
  now: number,
): { gap: number; report: number; line: string }[] {
  const named = new Set(store.eventsOfKind("gap.unanswered-named").map((e) => e.data.report));
  const out: { gap: number; report: number; line: string }[] = [];
  for (const g of store.listGaps()) {
    if ((g.state !== "reported" && g.state !== "reopened") || g.waiting_at !== null) continue;
    const changes = store.gapChanges(g.id);
    const last = changes.findLast((c) => c.change === "report");
    if (last === undefined || named.has(last.id) || now - last.at < CHECK_MS) continue;
    if (changes.some((c) => c.change === "answer" && c.id > last.id)) continue;
    const what = g.finding === null ? "Gap" : "Finding";
    out.push({
      gap: g.id,
      report: last.id,
      line: `${what} ${g.id} was reported over 48 hours ago and has no answer.`,
    });
  }
  return out;
}

/**
 * The lines for the EM digest: each approved gap with no fix card after 24 hours, named once.
 * `markNamed` stores that each was named; the caller runs it in the transaction that stores the
 * digest, so a failed insert names nothing.
 */
export function gapDigestLines(
  store: Store,
  now: number,
): { lines: string[]; markNamed: () => void } {
  const named = new Set(store.eventsOfKind("gap.digest-named").map((e) => e.data.approval));
  const lines: string[] = [];
  const marks: { gap: number; approval: number }[] = [];
  for (const g of store.listGaps()) {
    if (g.state !== "approved") continue;
    const approval = approvals(store, g).at(-1);
    if (approval === undefined || named.has(approval.id)) continue;
    if (now - approval.at < DAY_MS || fixCardOf(store, g, approval.id) !== undefined) continue;
    marks.push({ gap: g.id, approval: approval.id });
    lines.push(
      `Gap ${g.id} (${g.cause_kind} ${g.resource}) was approved over 24 hours ago and has no fix card.`,
    );
  }
  const reports = unansweredReports(store, now);
  for (const r of reports) lines.push(r.line);
  return {
    lines,
    markNamed: () => {
      for (const m of marks) store.appendEvent("gap.digest-named", m);
      for (const m of reports)
        store.appendEvent("gap.unanswered-named", { gap: m.gap, report: m.report });
    },
  };
}
