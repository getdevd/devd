/**
 * The windows of the launch proof check: a passing window and one that breaks each rule, filled
 * through the store code of devd. The check script runs the real report on them; a unit test reads
 * the same windows in process.
 */

import type { Rule } from "../../scripts/launch-proof-report.ts";
import type { Clock } from "../../src/core/clock.ts";
import { CardId, LinearId } from "../../src/core/ids.ts";
import { appendHold, releaseHold } from "../../src/core/provider-hold.ts";
import type { Store } from "../../src/core/store.ts";
import { recordOverride } from "../../src/flow/accept.ts";
import { recordChecksRead, recordMerged } from "../../src/ship/checks-records.ts";

const H = 3_600_000;
const MIN = 60_000;
/** The start of the passing window. */
export const FROM = Date.UTC(2026, 0, 10);
/** The end of the passing window: 20 hours. */
export const TO = FROM + 20 * H;
export const MILESTONE = "Launch";

/** A clock that the filler sets before each write. */
export class SetClock implements Clock {
  t = 0;
  now(): number {
    return this.t;
  }
  sleep(): Promise<void> {
    return Promise.resolve();
  }
  timer(): () => void {
    return () => {};
  }
}

/** What one case changes in the passing window. */
export type Tweak = {
  /** The tracker state of the second issue. */
  readonly state2?: string;
  /** The pull request number of the second issue; null stores none. */
  readonly pr2?: number | null;
  /** Stores no merge and no checks read for the second issue. */
  readonly noMerge2?: boolean;
  /** The outcome of the checks read of the second issue. */
  readonly checks2?: "merge" | "refused";
  /** The merge time of the second issue. */
  readonly merge2?: number;
  /** An extra write at a time that the filler sets. */
  readonly extra?: (store: Store, at: (t: number) => void) => void;
};

/** A case: the rule it breaks (null for the passing one), what it changes and how it runs. */
export type Case = {
  readonly name: string;
  readonly rule: Rule | null;
  readonly tweak?: Tweak;
  readonly count?: number;
  readonly to?: number;
};

const turn = (id: string, at: number, tool: string) => ({
  id,
  model: "claude-test",
  at,
  tool,
  usage: { input_tokens: 5, cache_read_tokens: 5, cache_creation_tokens: 5, output_tokens: 5 },
});

function session(
  store: Store,
  id: string,
  role: "engineer" | "em",
  card: string | null,
  at: number,
  extra: { launch_runner?: "claude" | "codex"; launch_provider?: string; started?: boolean } = {},
): void {
  store.insertSession({
    session_id: id,
    name: card === null ? `${role}-${id}` : `eng:${card}`,
    role,
    card_id: card,
    project: null,
    machine: "m",
    runtime: "claude",
    handle: id,
    cwd: "/w",
    status: "running",
    started_at: at,
    ...(extra.launch_runner === undefined ? {} : { launch_runner: extra.launch_runner }),
    ...(extra.launch_provider === undefined ? {} : { launch_provider: extra.launch_provider }),
    ...(extra.started === false ? {} : { by: { by: "tick", rule: "start" } }),
  });
}

/**
 * The passing window in `store`: two issues of the milestone, each merged with its own pull
 * request, a tool of `claude` everywhere, two holds, and a session with no card. Per issue the
 * tokens are 360 of the Engineer, 35 of one review call, 10 of one arbiter call and 10 of one spec
 * review: 415. The total is 830 and 20 more of the session with no card. The issues take 120 and
 * 240 minutes. The holds take 30 and 10 minutes.
 */
export function fill(store: Store, clock: SetClock, tweak: Tweak = {}): void {
  const at = (t: number): void => {
    clock.t = t;
  };
  const issues: { id: string; start: number; merge: number; pr: number | null }[] = [
    { id: "AGX-1", start: FROM + H, merge: FROM + 3 * H, pr: 11 },
    {
      id: "AGX-2",
      start: FROM + 2 * H,
      merge: tweak.merge2 ?? FROM + 6 * H,
      pr: tweak.pr2 === undefined ? 12 : tweak.pr2,
    },
  ];
  for (const [i, issue] of issues.entries()) {
    const state = i === 1 ? (tweak.state2 ?? "Done") : "Done";
    at(FROM);
    store.upsertTrackerCard({
      connection: "c1",
      linear_id: LinearId.parse(issue.id),
      title: "issue",
      state_id: "s",
      state_name: state,
      url: "",
      refreshed_at: FROM,
      item: JSON.stringify({
        id: issue.id,
        project: null,
        milestone: MILESTONE,
        labels: [],
      }),
    });
    store.upsertCard({
      card_id: CardId.parse(issue.id),
      repo: "devd",
      card_class: null,
      spawn_time: issue.start,
      merge_time: issue.merge,
      wall_time_ms: issue.merge - issue.start,
      input_tokens: 100,
      cache_read_tokens: 200,
      cache_creation_tokens: 10,
      output_tokens: 50,
    });
    at(issue.start);
    session(store, `s-${i + 1}`, "engineer", issue.id, issue.start);
    store.recordSegmentMessages(`s-${i + 1}`, [turn(`t-${i}`, issue.start + MIN, "claude")]);
    at(issue.start + 10 * MIN);
    store.appendEvent("review.call", {
      card: issue.id,
      round: 1,
      outcome: "PASS",
      tool: "claude",
      model: "claude-test",
      input_tokens: 10,
      cache_read_tokens: 20,
      cache_creation_tokens: 0,
      output_tokens: 5,
    });
    store.appendEvent("review.verdict", { card: issue.id, head: "h1", round: 1, verdict: "PASS" });
    store.appendEvent("review.arbiter", {
      card: issue.id,
      tool: "claude",
      model: "claude-test",
      input_tokens: 1,
      cache_read_tokens: 2,
      cache_creation_tokens: 3,
      output_tokens: 4,
    });
    store.addSpecReview({
      card_id: issue.id,
      round: 1,
      verdict: "PASS",
      reply: "ok",
      draft_sha256: "d",
      draft: null,
      call: {
        tool: "claude",
        model: "claude-test",
        model_version: null,
        input_tokens: 7,
        output_tokens: 3,
      },
    });
    store.appendEvent("verify.attempt", {
      card: issue.id,
      outcome: "passed",
      tree: "t1",
      duration_ms: 1000,
    });
    if (i === 1 && tweak.noMerge2 === true) continue;
    at(issue.merge - MIN);
    const refused = i === 1 && tweak.checks2 === "refused";
    recordChecksRead(store, {
      card: issue.id,
      head: "h1",
      rule: "all-runs",
      outcome: refused ? "refused" : "merge",
      results: [],
    });
    at(issue.merge);
    recordMerged(store, {
      card: issue.id,
      head: "h1",
      merge_commit: "c".repeat(40),
      ...(issue.pr === null ? {} : { pr: issue.pr }),
      no_environment: true,
    });
  }
  // A session with no card: its turns count in the total.
  at(FROM);
  session(store, "s-em", "em", null, FROM, { started: false });
  store.recordSegmentMessages("s-em", [turn("em-1", FROM + 30 * MIN, "claude")]);
  // A known reset: 30 minutes. An unknown reset, released after 10 minutes.
  at(FROM + 4 * H);
  appendHold(store, {
    tool: "claude",
    until: FROM + 4 * H + 30 * MIN,
    probe_at: null,
    source: "session",
    text: "limit",
  });
  at(FROM + 8 * H);
  appendHold(store, {
    tool: "claude",
    until: null,
    probe_at: FROM + 8 * H + 5 * MIN,
    source: "session",
    text: "limit",
  });
  at(FROM + 8 * H + 10 * MIN);
  releaseHold(store, "claude", "probe-ok");
  tweak.extra?.(store, at);
}

/** The cases: the passing window, then one window for each rule. */
export const CASES: readonly Case[] = [
  { name: "pass", rule: null },
  { name: "issue-count", rule: "issue-count", count: 3 },
  { name: "issue-done", rule: "issue-done", tweak: { state2: "In Review" } },
  { name: "merged-pr", rule: "merged-pr", tweak: { pr2: null } },
  { name: "checks-merge", rule: "checks-merge", tweak: { checks2: "refused" } },
  { name: "window-24h", rule: "window-24h", to: FROM + 25 * H },
  { name: "inside-window", rule: "inside-window", tweak: { merge2: FROM + 21 * H } },
  {
    name: "owner-answer",
    rule: "owner-answer",
    tweak: {
      extra: (s, at) => {
        at(FROM + 9 * H);
        s.appendEvent("owner_need.answered", { need: 1, card: "AGX-1", answer: "yes" });
      },
    },
  },
  {
    name: "manual-start",
    rule: "manual-start",
    tweak: {
      extra: (s, at) => {
        at(FROM + 9 * H);
        s.appendEvent("session.resume", { session: "s-1", by: "owner" });
      },
    },
  },
  {
    name: "manual-state",
    rule: "manual-state",
    tweak: {
      extra: (s, at) => {
        at(FROM + 9 * H);
        recordOverride(s, "AGX-2", "c1", "cli", "a move by hand");
      },
    },
  },
  {
    name: "claude-turns",
    rule: "claude-turns",
    tweak: {
      extra: (s, at) => {
        at(FROM + 9 * H);
        s.recordSegmentMessages("s-em", [turn("em-2", FROM + 9 * H, "codex")]);
      },
    },
  },
  {
    name: "claude-sessions",
    rule: "claude-sessions",
    tweak: {
      extra: (s, at) => {
        at(FROM + 9 * H);
        session(s, "s-x", "em", null, FROM + 9 * H, { launch_runner: "codex", started: false });
        s.recordSegmentMessages("s-x", [turn("x-1", FROM + 9 * H, "claude")]);
      },
    },
  },
  {
    name: "claude-reviews",
    rule: "claude-reviews",
    tweak: {
      extra: (s, at) => {
        at(FROM + 9 * H);
        s.appendEvent("review.call", { card: "AGX-1", round: 2, outcome: "PASS", tool: "codex" });
      },
    },
  },
];
