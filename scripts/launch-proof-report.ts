// biome-ignore-all lint/style/noRestrictedGlobals: a report script reads its own arguments and files.
/**
 * The launch proof report of one milestone for a named window. It reads the store through a
 * read-only connection and judges the rules of the proof; nothing else judges them.
 *   bun scripts/launch-proof-report.ts --milestone <name> --from <time> --to <time>
 *     [--count <n>] [--out <file>]
 * --count: how many issues the milestone must hold (default 20).
 * --out: the report file (default `evidence/launch-proof.txt` in the devd home).
 * The report lists each issue with its tokens, minutes to merge and review rounds, then the total
 * tokens, the usage-limit holds and the minutes held. The last line is `RESULT: PASS` or
 * `RESULT: FAIL`; the line before a FAIL names each failing rule.
 * Exit 0 for PASS, 1 for FAIL, 2 when the store cannot be read or an option is wrong.
 * The totals leave out the tokens of the decider, answerer and triage calls: the store does not
 * hold both their tokens and their tool.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { systemClock } from "../src/core/clock.ts";
import { devdHome, loadConfig } from "../src/core/config.ts";
import { trackerIdOf } from "../src/core/ids.ts";
import { ScopeItemJson } from "../src/core/scope.ts";
import {
  describeStoreError,
  type EventRow,
  type SessionRow,
  Store,
  type TurnDay,
} from "../src/core/store.ts";
import { buildReport, type CardLine } from "../src/metrics/report.ts";

export type ProofOptions = {
  readonly milestone: string;
  readonly from: number;
  readonly to: number;
  readonly count: number;
};

export type Proof = {
  readonly text: string;
  readonly pass: boolean;
  /** The names of the failing rules, in the order of `RULES`. */
  readonly failed: readonly string[];
};

/** The rules of the proof, in the order the report lists them. */
const RuleName = z.enum([
  "issue-count",
  "issue-done",
  "merged-pr",
  "checks-merge",
  "window-24h",
  "inside-window",
  "owner-answer",
  "manual-start",
  "manual-state",
  "claude-turns",
  "claude-sessions",
  "claude-reviews",
]);
export type Rule = z.infer<typeof RuleName>;
export const RULES: readonly Rule[] = RuleName.options;

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60_000;

/** The writers that are code of devd, not a person. A session of the store is one too. */
const DEVD_WRITERS: ReadonlySet<string> = new Set([
  "tick",
  "devd",
  "live-list",
  "backfill",
  "edit-restore",
]);

/** The events the report reads, oldest first. */
const EVENT_KINDS: readonly string[] = [
  "session.start",
  "session.resume",
  "session.stop-asked",
  "session.owner-prompt",
  "owner_prompt",
  "owner.reply",
  "owner_need.answered",
  "card.override",
  "card.moved",
  "ship.merged",
  "ship.checks-read",
  "review.call",
  "review.arbiter",
  "review.verdict",
  "verify.attempt",
  "spec.review",
  "pmv.verdict",
  "review.finding-waived",
  "review.waiver-rechecked",
  "provider.held",
  "provider.released",
];

type Issue = { readonly id: string; readonly state: string };

type Finding = { readonly rule: Rule; readonly detail: string };

const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

/** The issues of the milestone: the tracker cards whose last read names it, once per id. */
function issuesOf(store: Store, milestone: string): Issue[] {
  const newest = new Map<string, { at: number; state: string }>();
  for (const row of store.listTrackerCards()) {
    if (row.item == null) continue;
    const item = ScopeItemJson.safeParse(JSON.parse(row.item));
    if (!item.success || item.data.milestone !== milestone) continue;
    const kept = newest.get(row.linear_id);
    if (kept === undefined || row.refreshed_at > kept.at)
      newest.set(row.linear_id, { at: row.refreshed_at, state: row.state_name });
  }
  return [...newest.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, v]) => ({ id, state: v.state }));
}

/** Tokens a call reports in its event fields; null when one of the four is missing. */
function eventTokens(data: Readonly<Record<string, unknown>>): number | null {
  const parts = [
    data.input_tokens,
    data.cache_read_tokens,
    data.cache_creation_tokens,
    data.output_tokens,
  ].map(num);
  if (parts.some((p) => p === undefined)) return null;
  return parts.reduce<number>((a, b) => a + (b ?? 0), 0);
}

type IssueFacts = {
  readonly issue: Issue;
  readonly card: string;
  readonly tokens: number | null;
  readonly minutes: number | null;
  readonly rounds: number;
  readonly firstStart: number | null;
  readonly mergeTime: number | null;
};

/** What the rules read: the store, the window, the issues and the events of the store. */
type Ctx = {
  readonly store: Store;
  readonly o: ProofOptions;
  readonly issues: readonly Issue[];
  readonly events: readonly EventRow[];
  readonly facts: readonly IssueFacts[];
  readonly sessions: readonly SessionRow[];
  readonly turns: readonly TurnDay[];
};

/** True when the card (a key or a tracker id) is the issue. */
const belongs = (card: unknown, issue: Issue): boolean =>
  typeof card === "string" && trackerIdOf(card) === issue.id;

const ofIssue = (c: Ctx, card: unknown): Issue | undefined =>
  c.issues.find((i) => belongs(card, i));

const inWindow = (c: Ctx, at: number): boolean => at >= c.o.from && at <= c.o.to;

/** One hold of one tool, from its first event to its end. */
type Span = { readonly tool: string; readonly start: number; readonly end: number };

/**
 * The holds of the store as spans. A `provider.held` while the hold is still on (not released,
 * its reset not passed) moves the probe or fills in the reset of the same hold: no new hold.
 * A hold ends at the first of its release, its reset time and the end of the window.
 */
function holdSpans(events: readonly EventRow[], to: number): Span[] {
  const spans: Span[] = [];
  const open = new Map<string, { start: number; until: number | null }>();
  const close = (tool: string, at: number): void => {
    const h = open.get(tool);
    if (h === undefined) return;
    open.delete(tool);
    spans.push({ tool, start: h.start, end: Math.min(at, h.until ?? to, to) });
  };
  for (const e of events) {
    const tool = text(e.data.tool);
    if (tool === undefined) continue;
    if (e.kind === "provider.released") {
      close(tool, e.at);
      continue;
    }
    const until = num(e.data.until) ?? null;
    const h = open.get(tool);
    if (h !== undefined && (h.until === null || e.at < h.until)) {
      open.set(tool, { start: h.start, until: until ?? h.until });
      continue;
    }
    close(tool, e.at);
    open.set(tool, { start: e.at, until });
  }
  for (const tool of [...open.keys()]) close(tool, to);
  return spans;
}

const claudeOnly = (tool: string | null | undefined): boolean =>
  tool === null || tool === undefined || tool === "claude";

/** The engineer starts of an issue that are not a verifier's. */
function engineerStarts(events: readonly EventRow[], issue: Issue): number[] {
  return events
    .filter(
      (e) =>
        e.kind === "session.start" &&
        belongs(e.data.card, issue) &&
        e.data.role === "engineer" &&
        e.data.verifier !== true,
    )
    .map((e) => e.at);
}

/** The tokens of an issue's spec reviews and arbiter calls, which `buildReport` does not read. */
function extraTokens(
  store: Store,
  events: readonly EventRow[],
  issue: Issue,
  card: string,
): number {
  const keys = new Set<string>([card]);
  for (const e of events) if (belongs(e.data.card, issue)) keys.add(String(e.data.card));
  let total = 0;
  for (const e of events)
    if (e.kind === "review.arbiter" && belongs(e.data.card, issue))
      total += eventTokens(e.data) ?? 0;
  for (const key of keys)
    for (const s of store.specReviewsForCard(key))
      total += (s.review_input_tokens ?? 0) + (s.review_output_tokens ?? 0);
  return total;
}

/** The figures of each issue. */
function factsOf(
  store: Store,
  issues: readonly Issue[],
  events: readonly EventRow[],
): IssueFacts[] {
  const mine = store.listCards().filter((r) => issues.some((i) => belongs(r.card_id, i)));
  const report = buildReport(
    mine,
    {},
    new Map(),
    events.map((e) => ({ kind: e.kind, data: e.data })),
  );
  return issues.map((issue) => {
    const row = mine
      .filter((r) => belongs(r.card_id, issue))
      .sort((a, b) => (b.merge_time ?? 0) - (a.merge_time ?? 0))[0];
    const card = row?.card_id ?? issue.id;
    const line: CardLine | undefined = report.cards.find((l) => l.card_id === card);
    const starts = engineerStarts(events, issue);
    const firstStart = starts.length === 0 ? null : Math.min(...starts);
    const mergeTime = row?.merge_time ?? null;
    const own = line?.all_tokens_total ?? null;
    return {
      issue,
      card,
      tokens: own === null ? null : own + extraTokens(store, events, issue, card),
      minutes:
        firstStart === null || mergeTime === null ? null : (mergeTime - firstStart) / MINUTE_MS,
      rounds: Object.values(line?.scorecard.review_rounds ?? {}).reduce((a, b) => a + b, 0),
      firstStart,
      mergeTime,
    };
  });
}

/** The newest `ship.merged` of an issue. */
const mergedOf = (c: Ctx, issue: Issue): EventRow | undefined =>
  c.events.filter((e) => e.kind === "ship.merged" && belongs(e.data.card, issue)).at(-1);

/** The rules about the issues themselves. */
function issueRules(c: Ctx): Finding[] {
  const out: Finding[] = [];
  if (c.issues.length !== c.o.count)
    out.push({
      rule: "issue-count",
      detail: `the milestone holds ${c.issues.length} issues, not ${c.o.count}`,
    });
  for (const i of c.issues)
    if (i.state !== "Done") out.push({ rule: "issue-done", detail: `${i.id} is ${i.state}` });
  return out;
}

/** The rules about the merge of each issue: its pull request and the read of its checks. */
function mergeRules(c: Ctx): Finding[] {
  const out: Finding[] = [];
  const seen = new Map<number, string>();
  for (const { issue } of c.facts) {
    const merged = mergedOf(c, issue);
    const pr = num(merged?.data.pr);
    if (merged === undefined || pr === undefined) {
      out.push({ rule: "merged-pr", detail: `${issue.id} has no merged pull request number` });
    } else {
      const other = seen.get(pr);
      if (other !== undefined)
        out.push({
          rule: "merged-pr",
          detail: `${issue.id} and ${other} share pull request ${pr}`,
        });
      seen.set(pr, issue.id);
    }
    const read = c.events.some(
      (e) =>
        e.kind === "ship.checks-read" &&
        belongs(e.data.card, issue) &&
        merged !== undefined &&
        e.data.head === merged.data.head &&
        e.data.outcome === "merge",
    );
    if (!read)
      out.push({
        rule: "checks-merge",
        detail: `${issue.id} has no checks read of its merged head with outcome merge`,
      });
  }
  return out;
}

/** The rules about the window: its length and the facts that must lie inside it. */
function windowRules(c: Ctx): Finding[] {
  const out: Finding[] = [];
  if (c.o.to - c.o.from > DAY_MS)
    out.push({ rule: "window-24h", detail: "the window is longer than 24 hours" });
  const outside = (at: number | null): boolean => at === null || !inWindow(c, at);
  for (const f of c.facts) {
    if (outside(f.firstStart))
      out.push({
        rule: "inside-window",
        detail: `${f.issue.id}: the first Engineer start is missing or outside`,
      });
    if (outside(f.mergeTime))
      out.push({
        rule: "inside-window",
        detail: `${f.issue.id}: the merge time is missing or outside`,
      });
  }
  for (const e of c.events) {
    const issue = ofIssue(c, e.data.card);
    const counted = ["review.call", "review.arbiter", "verify.attempt"].includes(e.kind);
    if (counted && issue !== undefined && !inWindow(c, e.at))
      out.push({ rule: "inside-window", detail: `${issue.id}: a ${e.kind} event is outside` });
  }
  return out;
}

/** True when a writer is a person, or is not code of devd and not a session of the store. */
function human(c: Ctx, writer: string | undefined, manual: readonly string[]): boolean {
  if (writer === undefined) return false;
  if (manual.includes(writer)) return true;
  const known = c.sessions.some((s) => s.session_id === writer || s.name === writer);
  return !(known || DEVD_WRITERS.has(writer));
}

/** The finding of one event of the window that is a human act, or none. */
function humanAct(c: Ctx, e: EventRow): Finding | null {
  const d = e.data;
  switch (e.kind) {
    case "owner.reply":
    case "owner_need.answered":
      return { rule: "owner-answer", detail: `a ${e.kind} event` };
    case "session.owner-prompt":
    case "owner_prompt":
      return d.source === "person"
        ? {
            rule: "owner-answer",
            detail: `a prompt of a person in ${text(d.session) ?? "a session"}`,
          }
        : null;
    case "session.start":
    case "session.resume":
      return human(c, text(d.by), ["owner"])
        ? { rule: "manual-start", detail: `a ${e.kind} by ${text(d.by)}` }
        : null;
    case "session.stop-asked": {
      const who = text(d.actor ?? d.by);
      return human(c, who, ["owner", "cli"])
        ? { rule: "manual-state", detail: `a stop asked by ${who}` }
        : null;
    }
    case "card.override":
      return human(c, text(d.actor), ["owner", "cli"])
        ? { rule: "manual-state", detail: `an override by ${text(d.actor)}` }
        : null;
    case "card.moved":
      return ofIssue(c, d.card) !== undefined &&
        human(c, text(d.actor), ["owner", "cli", "observed"])
        ? { rule: "manual-state", detail: `a move of ${String(d.card)} by ${text(d.actor)}` }
        : null;
    default:
      return null;
  }
}

/** The rules about human action in the window. */
function humanRules(c: Ctx): Finding[] {
  const out: Finding[] = [];
  const sent = c.store.ownerCommandMessages(c.o.from).filter((m) => m.at <= c.o.to).length;
  if (sent > 0) out.push({ rule: "owner-answer", detail: `${sent} messages from the owner` });
  for (const e of c.events) {
    const found = inWindow(c, e.at) ? humanAct(c, e) : null;
    if (found !== null) out.push(found);
  }
  return out;
}

/** True when a provider of a session is not Claude's. */
const foreignProvider = (s: SessionRow): boolean =>
  s.launch_runner === "codex" ||
  (s.launch_provider != null && !["claude", "anthropic"].includes(s.launch_provider));

/** The rules that every turn of the window is Claude's, and every session that had one. */
function turnRules(c: Ctx): Finding[] {
  const out: Finding[] = [];
  for (const t of c.turns)
    if (!claudeOnly(t.tool))
      out.push({ rule: "claude-turns", detail: `a turn of ${t.session_id} by tool ${t.tool}` });
  const withTurns = new Set(c.turns.map((t) => t.session_id));
  for (const s of c.sessions)
    if (withTurns.has(s.session_id) && foreignProvider(s))
      out.push({
        rule: "claude-sessions",
        detail: `${s.session_id} runs ${s.launch_runner ?? ""} ${s.launch_provider ?? ""}`.trim(),
      });
  return out;
}

/** The rules that every review, arbiter call and spec review of an issue is Claude's. */
function reviewRules(c: Ctx): Finding[] {
  const out: Finding[] = [];
  for (const e of c.events) {
    const issue = ofIssue(c, e.data.card);
    const reviewed = e.kind === "review.call" || e.kind === "review.arbiter";
    if (reviewed && issue !== undefined && !claudeOnly(text(e.data.tool)))
      out.push({
        rule: "claude-reviews",
        detail: `${issue.id}: a ${e.kind} by ${text(e.data.tool)}`,
      });
  }
  for (const f of c.facts)
    for (const s of c.store.specReviewsForCard(f.card))
      if (!claudeOnly(s.review_tool))
        out.push({
          rule: "claude-reviews",
          detail: `${f.issue.id}: a spec review by ${s.review_tool}`,
        });
  return out;
}

/** The lines of the issues, the totals and the holds. */
function figureLines(c: Ctx): string[] {
  const { o } = c;
  const spans = holdSpans(
    c.events.filter((e) => e.kind === "provider.held" || e.kind === "provider.released"),
    o.to,
  ).filter((s) => s.start <= o.to && s.end >= o.from);
  const heldMs = spans.reduce(
    (n, s) => n + Math.max(0, Math.min(s.end, o.to) - Math.max(s.start, o.from)),
    0,
  );
  const cardless = new Set(c.sessions.filter((s) => s.card_id === null).map((s) => s.session_id));
  const loose = c.turns
    .filter((t) => cardless.has(t.session_id))
    .reduce(
      (n, t) =>
        n + t.input_tokens + t.cache_read_tokens + t.cache_creation_tokens + t.output_tokens,
      0,
    );
  const issueTokens = c.facts.reduce((n, f) => n + (f.tokens ?? 0), 0);
  return [
    "Issues:",
    ...c.facts.map(
      (f) =>
        `  ${f.issue.id}  ${f.issue.state}  tokens ${f.tokens ?? "no data"}  minutes to merge ${
          f.minutes === null ? "no data" : f.minutes.toFixed(1)
        }  review rounds ${f.rounds}`,
    ),
    "",
    `Issues counted: ${c.issues.length} of ${o.count}`,
    `Total tokens: ${issueTokens + loose} (issues ${issueTokens}, sessions with no card ${loose})`,
    "The totals leave out the decider, answerer and triage calls.",
    `Usage-limit holds: ${spans.length}`,
    `Minutes held: ${(heldMs / MINUTE_MS).toFixed(1)}`,
  ];
}

/** Builds the report of the milestone and judges its rules. */
export function buildProof(store: Store, o: ProofOptions): Proof {
  const issues = issuesOf(store, o.milestone);
  const events = store.eventsOfKind(...EVENT_KINDS);
  const c: Ctx = {
    store,
    o,
    issues,
    events,
    facts: factsOf(store, issues, events),
    sessions: store.listSessions(),
    turns: store.turnsSince(o.from).filter((t) => t.at <= o.to),
  };
  const findings = [
    ...issueRules(c),
    ...mergeRules(c),
    ...windowRules(c),
    ...humanRules(c),
    ...turnRules(c),
    ...reviewRules(c),
  ];
  const failed = RULES.filter((r) => findings.some((f) => f.rule === r));
  const iso = (t: number): string => new Date(t).toISOString();
  const lines: string[] = [
    `Launch proof: milestone ${o.milestone}`,
    `Window: ${iso(o.from)} to ${iso(o.to)}`,
    "",
    ...figureLines(c),
    "",
    ...RULES.map((r) => {
      const mine = findings.filter((f) => f.rule === r);
      return mine.length === 0
        ? `rule ${r}: ok`
        : `rule ${r}: FAIL ${mine.map((f) => f.detail).join("; ")}`;
    }),
    "",
    ...(failed.length === 0 ? [] : [`Failing rules: ${failed.join(", ")}`]),
    `RESULT: ${failed.length === 0 ? "PASS" : "FAIL"}`,
  ];
  return { text: `${lines.join("\n")}\n`, pass: failed.length === 0, failed };
}

/** The value of `--name` in `argv`; undefined when it is missing. */
function flag(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
}

const USAGE =
  "usage: bun scripts/launch-proof-report.ts --milestone <name> --from <time> --to <time> [--count <n>] [--out <file>]";

function main(argv: readonly string[]): number {
  const milestone = flag(argv, "--milestone");
  const from = Date.parse(flag(argv, "--from") ?? "");
  const to = Date.parse(flag(argv, "--to") ?? "");
  const count = Number(flag(argv, "--count") ?? "20");
  if (
    milestone === undefined ||
    Number.isNaN(from) ||
    Number.isNaN(to) ||
    !Number.isInteger(count) ||
    to < from
  ) {
    console.error(USAGE);
    return 2;
  }
  const home = devdHome(process.env);
  const config = loadConfig(join(home, "config.json"));
  const path = (config.ok ? config.value.db_path : undefined) ?? join(home, "devd.db");
  const store = Store.openReadOnly(path, systemClock);
  if (!store.ok) {
    console.error(`launch-proof-report: ${describeStoreError(store.error)}`);
    return 2;
  }
  try {
    const proof = buildProof(store.value, { milestone, from, to, count });
    const out = resolve(flag(argv, "--out") ?? join(home, "evidence", "launch-proof.txt"));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, proof.text);
    process.stdout.write(proof.text);
    return proof.pass ? 0 : 1;
  } finally {
    store.value.close();
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
