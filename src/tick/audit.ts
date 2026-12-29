import { createHash } from "node:crypto";
import { type AlarmMessage, alarmHolds, clearAlarm, sendAlarm } from "../core/alarm.ts";
import { projectNamespace } from "../core/card-namespaces.ts";
import { tickTriage } from "../core/config.ts";
import { resumesFold } from "../core/folds/resumes.ts";
import { suppressedNeed } from "../core/gap.ts";
import { cardKey, engineerName, LinearId, storedKey, trackerId, trackerIdOf } from "../core/ids.ts";
import type { MessageKind } from "../core/message-kinds.ts";
import { unmetOwnerNeeds } from "../core/owner-need.ts";
import { err, ok, type Result } from "../core/result.ts";
import { chiefAlone } from "../core/stand-in.ts";
import type { EventRow, SessionRow, Store } from "../core/store.ts";
import { isOperator } from "../messages/address.ts";
import { runnerOf } from "../sessions/lifecycle.ts";
import { leftForLimitOf } from "../sessions/limit-quiet.ts";
import { boxText, paneHoldsDraft, plainPane } from "../sessions/pane-text.ts";
import { takesEngineers } from "../sessions/place.ts";
import { refOf } from "../sessions/ref.ts";
import { describeSessionError } from "../sessions/runner.ts";
import { ownedBy } from "../sessions/target.ts";
import { openConnection } from "../trackers/cards.ts";
import { cardOfFinding, settledCards } from "./audit-settled.ts";
import { openFindingBlocker, projectOfCardSession } from "./blocker.ts";
import { TickCallError } from "./calls.ts";
import { closeCosStuck, openCosStuck } from "./cos-stuck.ts";
import { autoSpawnEnabled } from "./finish.ts";
import { activeParks, parkExpired } from "./park.ts";
import { messageOf, recordError, type TickCtx } from "./pass.ts";
import { retireIdleStanding } from "./standing-retire.ts";
import { markStuckSessions } from "./stuck-session.ts";
import { firstStartable } from "./tl-wake.ts";
import { storedTriage, type TriageEntry, triageBatch, triageText } from "./triage.ts";
import { idle, knownScreen, knownState } from "./triage-rules.ts";
import { clearTrustPrompt, trustPromptShown } from "./trust-prompt.ts";

const MINUTE_MS = 60_000;

/** How long a ready card may wait with no Engineer running or blocked. */
const NO_ENGINEERS_MS = 10 * MINUTE_MS;
/** How long a slot may stay free with no ready card. */
const IDLE_SLOT_MS = 30 * MINUTE_MS;
/** Lines read from a pane, and lines at its end that show a tool line. */
const PANE_LINES = 40;
const BUSY_LINES = 6;
/** The pane frame characters; a triage reason may quote them, and no wake carries them. */
const FRAME_CHARS = /[─❯]/gu;
const BUSY_WORDS = "esc to interrupt";
/** A pane read that takes longer than this is a failed read. */
const READ_MS = 2_000;
/** How long a block may stand with no open ask, and a message may stay unacked. */
const BLOCKED_NO_ASK_MS = 30 * MINUTE_MS;
const STALE_MESSAGE_MS = 30 * MINUTE_MS;
/** How long an owner need may stay unmet before the EM is told. */
const OWNER_NEED_MS = 30 * MINUTE_MS;
const ASK_UNANSWERED_MS = 5 * MINUTE_MS;

/** Minutes of renewed waits for one reason after which the TL gets one audit line. */
const LONG_WAIT_MINUTES = 240;

/** After this age the escalation to the EM owns an ask, so the TL gets no more nudge for it. */
const ASK_TL_NUDGE_MAX_MS = 30 * MINUTE_MS;

/** One finding per ask to a running TL that has waited 5 to 30 minutes. */
function tlAskFindings(store: Store, tls: SessionRow[], now: number): Finding[] {
  const addrs = new Set(tls.flatMap((s) => (s.project === null ? [] : [`tl:${s.project}`])));
  const out: Finding[] = [];
  for (const addr of addrs) {
    for (const m of store.unansweredAsksTo(addr, now - ASK_UNANSWERED_MS)) {
      // An older ask is with the EM, or its sender ended long ago.
      if (m.created_at < now - ASK_TL_NUDGE_MAX_MS) continue;
      const card = m.card_id === null ? "" : ` (${m.card_id})`;
      out.push({
        key: `ask-unanswered:${m.id}`,
        kind: "ask-unanswered",
        session: null,
        card: m.card_id ?? null,
        owner: addr,
        detail: `ask ${m.id}${card} waits for your answer: ${m.text.slice(0, 80)}`,
      });
    }
  }
  return out;
}

/**
 * The audit record of a check is its newest `tick.audit` event: `since` is the time its
 * condition was first seen (null when cleared).
 */
type AuditState = { since: number | null };

export function auditState(store: Store, name: string): AuditState {
  const e = store.eventWhere("tick.audit", { check: name }, "newest");
  const since = typeof e?.data.since === "number" ? e.data.since : null;
  return { since };
}

function saveAudit(store: Store, name: string, state: AuditState): void {
  store.appendEvent("tick.audit", { check: name, since: state.since });
}

/** What the ready-no-engineer check reads of an audit pass. */
export type ReadyCtx = Pick<AuditCtx, "store" | "config" | "env" | "tracker" | "calls"> & {
  readonly life: { readonly clock: AuditCtx["life"]["clock"] };
};

/** A ready card with the project whose tracker connection found it. */
export type ReadyCard = { readonly card: string; readonly project: string };

/**
 * The card that has waited 10 minutes with no Engineer running or blocked, else null. The card
 * is the first one the tick would start, read from the live tracker, so a card that is Done,
 * parked, blocked, a parent or unreviewed is never named. The `since` time is set at the first
 * pass that finds the condition and cleared at the first that does not; a failed tracker read
 * leaves it as it is.
 */
export async function readyNoEngineer(ctx: ReadyCtx, now: number): Promise<ReadyCard | null> {
  const { store } = ctx;
  const terminal = new Set<string>(
    store.trackerCardsAt("done", "canceled").map((c) => c.linear_id),
  );
  const engineers = store.listSessions().filter((r) => r.role === "engineer");
  // The latest start of an Engineer of each card: an older blocked attempt is replaced.
  const latest = new Map<string, number>();
  for (const r of engineers)
    if (r.card_id !== null)
      latest.set(r.card_id, Math.max(latest.get(r.card_id) ?? 0, r.started_at));
  const engineer = engineers.some(
    (r) =>
      r.status !== "gone" ||
      (r.exit_reason === "blocked" &&
        r.card_id !== null &&
        r.started_at >= (latest.get(r.card_id) ?? 0) &&
        !terminal.has(r.card_id)),
  );
  const name = "no-engineers";
  const clear = (): null => {
    if (auditState(store, name).since !== null) saveAudit(store, name, { since: null });
    return null;
  };
  if (engineer) return clear();
  const ready = await liveStartable(ctx);
  if (ready === undefined) return null;
  if (ready === null) return clear();
  const state = auditState(store, name);
  const since = state.since ?? now;
  if (state.since === null) saveAudit(store, name, { since });
  return now - since < NO_ENGINEERS_MS ? null : ready;
}

/**
 * The key of a tracker id in the namespace of the project that found it: a bare id can exist in
 * two trackers. An id with no namespace stays as it is.
 */
function qualified(config: ReadyCtx["config"], project: string, card: string): string {
  const namespace = projectNamespace(config, project);
  return namespace === undefined || !LinearId.safeParse(card).success
    ? card
    : cardKey(namespace, card);
}

/**
 * The first card the tick would start now in any project, null when none, undefined when a
 * tracker read failed and no card was found.
 */
async function liveStartable(ctx: ReadyCtx): Promise<ReadyCard | null | undefined> {
  let unread = false;
  if (ctx.env === undefined || ctx.tracker === undefined) return undefined;
  for (const project of Object.keys(ctx.config.projects ?? {})) {
    // A project with automatic start off is never started by the tick, so its card is not waiting.
    if (!autoSpawnEnabled(ctx, project)) continue;
    try {
      const open = openConnection(ctx.config, project, ctx.env, ctx.tracker);
      if (!open.ok) {
        unread = true;
        continue;
      }
      const card = await firstStartable({ ...ctx, env: ctx.env, tracker: ctx.tracker }, open.value);
      if (card === undefined) unread = true;
      else if (card !== null) return { card: qualified(ctx.config, project, card), project };
    } catch {
      unread = true;
    }
  }
  return unread ? undefined : null;
}

/** The reasons of the parks of cards not yet done, each with its count, as text. */
function parkReasons(
  parks: readonly { card: string; reason: string }[],
  terminal: ReadonlySet<string>,
): string {
  const counts = new Map<string, number>();
  for (const p of parks) {
    if (terminal.has(p.card)) continue;
    const reason = p.reason.trim() === "" ? "no reason given" : p.reason.trim();
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return [...counts].map(([r, n]) => `${r} (${n})`).join(", ");
}

/**
 * The wake text of a free slot with nothing to start, once it has stood for 30 minutes; else null.
 * Free slots are the slots of the machines that take Engineers, less the running Engineers. A
 * Todo card that is not parked is ready. The `since` time is set at the first pass that finds
 * a free slot and no ready card, and cleared at the first that does not.
 */
export function idleSlot(store: Store, config: AuditCtx["config"], now: number): string | null {
  const machines = config.machines ?? {};
  const slots = Object.entries(machines)
    .filter(([alias, m]) => takesEngineers(alias, m, machines))
    .reduce((sum, [, m]) => sum + m.slots, 0);
  const running = store.runningSessions().filter((r) => r.role === "engineer").length;
  const free = slots - running;
  const parks = [...activeParks(store).values()].filter((p) => !parkExpired(p, now));
  const held = new Set<string>(parks.map((p) => p.card));
  const ready = store.readyTrackerCards().some((c) => !held.has(c.linear_id));
  const name = "idle-slot";
  const state = auditState(store, name);
  if (free <= 0 || ready) {
    if (state.since !== null) saveAudit(store, name, { since: null });
    return null;
  }
  const since = state.since ?? now;
  if (state.since === null) saveAudit(store, name, { since });
  if (now - since < IDLE_SLOT_MS) return null;
  const reasons = parkReasons(
    parks,
    new Set(store.trackerCardsAt("done", "canceled").map((c) => c.linear_id)),
  );
  const plural = free === 1 ? "slot" : "slots";
  return `${free} free ${plural} and no card is ready to start for 30 minutes. Parked cards by reason: ${reasons === "" ? "none" : reasons}`;
}

/**
 * An Engineer session blocked for 30 minutes with no open ask for that block. An ask counts
 * when the session sent it after its last resume and previous block (by event order) and nothing has answered it.
 */
export function blockedNoAsk(store: Store, now: number): SessionRow[] {
  const found: SessionRow[] = [];
  const { resumeBySession, notedAsks } = store.fold(resumesFold);
  // Cards whose own stage is terminal. No live tracker request is made.
  const terminal = new Set<string>(
    store.trackerCardsAt("done", "canceled").map((c) => c.linear_id),
  );
  const sessions = store.listSessions();
  // The latest start of an Engineer of each card: an attempt that started before it is replaced.
  const latest = new Map<string, number>();
  for (const s of sessions)
    if (s.role === "engineer" && s.card_id !== null)
      latest.set(s.card_id, Math.max(latest.get(s.card_id) ?? 0, s.started_at));
  const candidates = sessions.flatMap((session) => {
    if (
      session.role !== "engineer" ||
      session.exit_reason !== "blocked" ||
      session.card_id === null ||
      session.started_at < (latest.get(session.card_id) ?? 0) ||
      terminal.has(session.card_id) ||
      // An operator stopped this attempt on purpose. A resume clears the record.
      isOperator(session.stop_actor)
    )
      return [];
    const blocks = store
      .cardEventsOfKind(session.card_id, "card.blocked")
      .filter((e) => e.data.session === session.session_id);
    const resume = resumeBySession.get(session.session_id);
    const first = blocks.find((e) => e.id > (resume?.id ?? 0)) ?? blocks.at(-1);
    return first === undefined || now - first.at < BLOCKED_NO_ASK_MS
      ? []
      : [{ session, card: session.card_id, blocks, resume }];
  });
  if (candidates.length === 0) return found;
  const allAsks = store.openAsksFrom(
    candidates.flatMap(({ session, card }) => [session.session_id, engineerName(storedKey(card))]),
  );
  for (const { session: s, card, blocks, resume } of candidates) {
    // Requests must follow the previous block and last resume, and still be open.
    const after = Math.max(blocks.at(-2)?.id ?? 0, resume?.id ?? 0);
    const asks = allAsks.filter(
      (a) => a.from_addr === s.session_id || a.from_addr === engineerName(storedKey(card)),
    );
    const open = new Set(asks.map((a) => a.id));
    let byEvent = false;
    store.eachEventNewestFirst(
      "ask.sent",
      { session: s.session_id },
      (e) => {
        byEvent = typeof e.data.ask === "number" && open.has(e.data.ask);
        return !byEvent;
      },
      after,
    );
    // Older asks lack events, so compare their timestamps with the last block and resume.
    const mark = Math.max(blocks.at(-2)?.at ?? -1, resume?.at ?? -1);
    const legacy = (a: { created_at: number }) =>
      mark < 0 ? a.created_at >= s.started_at : a.created_at > mark;
    const asked = byEvent || asks.some((a) => !notedAsks.has(a.id) && legacy(a));
    if (!asked) found.push(s);
  }
  return found;
}

/** How many failures in a row make a retry loop. */
const LOOP_FAILURES = 3;
const GATE_COMMANDS = ["review", "ship", "done", "verify", "pmv"];

/** The line and first event id of the failure streak at the end of `events`; null under 3 in a row. */
function streakOf(events: readonly EventRow[]): { line: string; state: number } | null {
  const last = events.at(-1);
  if (last === undefined || last.kind !== "command.failed") return null;
  const line = String(last.data.line ?? "");
  // A failure with no recorded reason is not known to be the same as any other.
  if (line === "") return null;
  const same = (e: EventRow) => e.kind === "command.failed" && String(e.data.line ?? "") === line;
  const start = events.findLastIndex((e) => !same(e)) + 1;
  const first = events[start];
  return first !== undefined && events.length - start >= LOOP_FAILURES
    ? { line, state: first.id }
    : null;
}

/**
 * The running Engineers that ran one gate command to the same failure three times in a row.
 * Only the events of the Engineer's own session count. `state` is the id of the first
 * failure of the current streak.
 */
export function retryLoops(
  store: Store,
  sessions: readonly SessionRow[],
): { session: SessionRow; card: string; command: string; line: string; state: number }[] {
  const found: ReturnType<typeof retryLoops> = [];
  for (const s of sessions) {
    if (s.role !== "engineer" || s.card_id === null) continue;
    for (const command of GATE_COMMANDS) {
      // A session that started before the release recorded its bare card id in the key.
      const keys = new Set([s.card_id, trackerIdOf(s.card_id)].map((c) => `${c}|${command}`));
      const events = [...keys]
        .flatMap((key) => [
          ...store.eventsWithKey("command.failed", key),
          ...store.eventsWithKey("command.ok", key),
        ])
        .filter((e) => e.data.session === s.session_id)
        // A review that met a usage limit (exit 6) is a wait: it stays out of the streak.
        .filter((e) => !(command === "review" && e.kind === "command.failed" && e.data.exit === 6))
        .sort((a, b) => a.id - b.id);
      const streak = streakOf(events);
      if (streak !== null) found.push({ session: s, card: s.card_id, command, ...streak });
    }
  }
  return found;
}

/** The EM or TL session a message address names, or null; a session id names any state. */
function addressee(sessions: readonly SessionRow[], to: string): SessionRow | null {
  const byId = sessions.find((r) => r.session_id === to);
  if (byId !== undefined) return byId.role === "em" || byId.role === "tl" ? byId : null;
  const live = sessions.filter((r) => r.status !== "gone");
  if (to === "em") return live.findLast((r) => r.role === "em") ?? null;
  if (!to.startsWith("tl:")) return null;
  return live.findLast((r) => r.role === "tl" && r.project === to.slice(3)) ?? null;
}

/** A message to the EM or a TL, an ask with an auto reply included, unacked for 30 minutes. */
export function staleMessage(
  store: Store,
  now: number,
): { session: SessionRow | null; to: string }[] {
  const sessions = store.listSessions();
  const seen = new Set<string>();
  const found: { session: SessionRow | null; to: string }[] = [];
  for (const m of store.unackedMessages()) {
    if (now - m.created_at < STALE_MESSAGE_MS) continue;
    const session = addressee(sessions, m.to_addr);
    if (session === null && m.to_addr !== "em" && !m.to_addr.startsWith("tl:")) continue;
    const id = session?.session_id ?? m.to_addr;
    if (seen.has(id)) continue;
    seen.add(id);
    found.push({ session, to: m.to_addr });
  }
  return found;
}

export type FindingKind =
  | "ready-no-engineer"
  | "idle-slot"
  | "owner-need-open"
  | "blocked-no-ask"
  | "stale-message"
  | "ask-unanswered"
  | "retry-loop"
  | "long-wait"
  | "triage";

/** The message kind of the wake of each finding kind. */
const AUDIT_MESSAGE_KIND: Readonly<
  Record<FindingKind, { readonly lead: MessageKind; readonly em: MessageKind }>
> = {
  "ready-no-engineer": { lead: "audit-ready-no-engineer-lead", em: "audit-ready-no-engineer-em" },
  "idle-slot": { lead: "audit-idle-slot-lead", em: "audit-idle-slot-em" },
  "owner-need-open": { lead: "audit-owner-need-open-lead", em: "audit-owner-need-open-em" },
  "blocked-no-ask": { lead: "audit-blocked-no-ask-lead", em: "audit-blocked-no-ask-em" },
  "stale-message": { lead: "audit-stale-message-lead", em: "audit-stale-message-em" },
  "ask-unanswered": { lead: "audit-ask-unanswered-lead", em: "audit-ask-unanswered-em" },
  "retry-loop": { lead: "audit-retry-loop-lead", em: "audit-retry-loop-em" },
  "long-wait": { lead: "audit-long-wait-lead", em: "audit-long-wait-em" },
  triage: { lead: "audit-triage-lead", em: "audit-triage-em" },
};

/** The message kind of a finding for one recipient: one kind for a team lead and one for the rest. */
const auditKind = (finding: FindingKind, to: string): MessageKind =>
  AUDIT_MESSAGE_KIND[finding][to.startsWith("tl:") ? "lead" : "em"];

/**
 * The alarm kind of a finding kind: one for both roles, so a state that was sent to one role is not
 * sent again to the other. It is the name the kind had before the split.
 */
const alarmKindOf = (finding: string): string => `audit-${finding}`;

/** The findings that open a blocker for the card's TL and send no message of their own. */
const BLOCKER_FINDINGS: ReadonlySet<FindingKind> = new Set([
  "ready-no-engineer",
  "blocked-no-ask",
  "retry-loop",
]);

/** One thing the audit found. `owner` is the address that gets the wake. */
export type Finding = {
  readonly key: string;
  readonly kind: FindingKind;
  readonly session: string | null;
  readonly card: string | null;
  /** The projects that share the connection of a card with no session: its tracker names one. */
  readonly projects?: readonly string[];
  /** The name in the wake prefix when neither a session nor a card names the subject. */
  readonly subject?: string;
  readonly owner: string;
  /** Further addresses that get the same wake. */
  readonly also?: readonly string[];
  /** The wake text for a finding whose text depends on the case; else `DETAIL` gives it. */
  readonly detail?: string;
  /** The resend state; `stateOf` returns it before `detail` when set. */
  readonly state?: string;
};

const DETAIL: Record<FindingKind, string> = {
  "ready-no-engineer": "a ready card waits and no Engineer has run or been blocked for 10 minutes",
  "idle-slot": "a slot has been free and no card ready for 30 minutes",
  "owner-need-open": "an owner need has stayed unmet for 30 minutes",
  "blocked-no-ask": "an Engineer has been blocked for 30 minutes and no open ask covers the block",
  "stale-message": "a message to the EM or a TL has stayed unacked for 30 minutes",
  "ask-unanswered": "an ask to the EM or a TL has waited 5 minutes for a reply",
  "retry-loop": "a gate command failed 3 times in a row with the same first error line",
  "long-wait": "an Engineer has renewed a wait for the same reason over 4 hours",
  triage: "a model read the changed pane",
};

/** Who gets the wake for a session of this role and project: its TL, else the EM; a TL's EM; the EM's owner. */
function ownerOfSession(store: Store, role: SessionRow["role"], project: string | null): string {
  if (role === "em") return "owner";
  if (role === "tl") return "em";
  const tl = store.runningSessions().find((r) => r.role === "tl" && r.project === project);
  return tl === undefined || project === null ? "em" : `tl:${project}`;
}

/** The pane of a running session as read this pass. */
type PaneRead = {
  readonly hash: string;
  readonly lines: readonly string[];
  /** True when the input box holds typed text; a dim suggestion is not a draft. */
  readonly draft: boolean;
};

const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Reads a pane captured with styles: the plain text holds no dim suggestion. */
function paneRead(styled: string): PaneRead {
  const text = plainPane(styled);
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return { hash: hashOf(text), lines, draft: paneHoldsDraft(styled) };
}

/** What the audit reads of a tick pass. */
export type AuditCtx = Pick<
  TickCtx,
  "store" | "failed" | "tally" | "config" | "life" | "tell" | "calls" | "triageLog"
> & {
  /** The environment that names the devd home, for `decisions.md`; unset reads no decisions. */
  readonly env?: TickCtx["env"];
  /** The tracker factory; with `env` it reads which tracker project a card sits in. */
  readonly tracker?: TickCtx["tracker"];
  /** The worker calls; the stuck rule reads the machine of a stuck session through them. */
  readonly seams?: TickCtx["seams"];
  /** Runs a slow call with the sessions lock released. */
  readonly unlocked?: TickCtx["unlocked"];
};

/** Runs `work` and says whether it finished before its time ran out. */
export type Bound = <T>(work: Promise<T>) => Promise<{ done: true; value: T } | { done: false }>;

/** The bound of a pass: the call deadline of its `TickCalls`; a ctx without one waits for the read. */
const boundOf =
  (calls: AuditCtx["calls"]): Bound =>
  async (work) => {
    if (calls === undefined) return { done: true, value: await work };
    try {
      return { done: true, value: await calls.call("audit pane", () => work, READ_MS) };
    } catch (e) {
      if (e instanceof TickCallError) return { done: false };
      throw e;
    }
  };

/** One pane read, as a failed read when it takes longer than `READ_MS`. */
async function readOnce(
  ctx: AuditCtx,
  row: SessionRow,
  bound: Bound,
  styled: boolean,
): Promise<Result<string, string>> {
  const read = runnerOf(row, ctx.life)
    .pane(refOf(row), PANE_LINES, styled ? { styled: true } : undefined)
    .then((res) => (res.ok ? ok(res.value) : err(describeSessionError(res.error))))
    .catch((e: unknown) => err(messageOf(e)));
  const got = await bound(read);
  return got.done ? got.value : err(`no answer in ${READ_MS} ms`);
}

/**
 * One pane read. The plain read comes from the shared snapshot of a worker pass. Only a pane
 * whose input box holds text is read again with styles, to tell a dim suggestion from typed text.
 */
async function readOne(
  ctx: AuditCtx,
  row: SessionRow,
  bound: Bound,
): Promise<Result<string, string>> {
  const plain = await readOnce(ctx, row, bound, false);
  if (!plain.ok || (boxText(plain.value) ?? "") === "") return plain;
  return readOnce(ctx, row, bound, true);
}

/** Reads each running Engineer, TL and EM pane on its own; null for a pane that could not be read. */
async function readPanes(ctx: AuditCtx, sessions: readonly SessionRow[], bound: Bound) {
  const panes = new Map<string, PaneRead | null>();
  for (const row of sessions) {
    const res = await readOne(ctx, row, bound);
    if (!res.ok) {
      panes.set(row.session_id, null);
      noteFailed(ctx, row, res.error);
      continue;
    }
    panes.set(row.session_id, paneRead(res.value));
  }
  return panes;
}

/** Records one `audit.pane-failed` per session until a read works. */
function noteFailed(ctx: AuditCtx, row: SessionRow, error: string): void {
  const rec = ctx.store.auditStall(row.session_id);
  if (rec?.readFailed === true) return;
  ctx.store.appendEvent("audit.pane-failed", { session: row.session_id, error });
  ctx.store.saveAuditStall(row.session_id, {
    paneHash: rec?.paneHash ?? "",
    since: rec?.since ?? ctx.life.clock.now(),
    readFailed: true,
    busyAt: rec?.busyAt ?? null,
  });
}

/**
 * Stores the pane record of each read pane: its hash, the time it first showed, and the last time
 * a tool line showed in its last 6 lines. A new hash restarts the time. A read that works clears
 * the failed mark. A still pane is no finding: the stuck session rule and the triage read the
 * record.
 */
function recordPanes(
  ctx: AuditCtx,
  sessions: readonly SessionRow[],
  panes: Map<string, PaneRead | null>,
): number {
  const now = ctx.life.clock.now();
  for (const row of sessions) {
    const pane = panes.get(row.session_id) ?? null;
    if (pane === null) continue;
    const stored = ctx.store.auditStall(row.session_id);
    const busy = pane.lines.slice(-BUSY_LINES).some((l) => l.includes(BUSY_WORDS));
    const busyAt = busy ? now : (stored?.busyAt ?? null);
    const changed = stored === null || stored.paneHash !== pane.hash;
    // The time of a hold is no still time: the clock starts again each pass until the hold is over.
    if (leftForLimitOf(ctx, row)) {
      ctx.store.saveAuditStall(row.session_id, {
        paneHash: pane.hash,
        since: now,
        readFailed: false,
        busyAt,
      });
      continue;
    }
    if (!changed && !busy && !stored.readFailed) continue;
    ctx.store.saveAuditStall(row.session_id, {
      paneHash: pane.hash,
      since: changed ? now : stored.since,
      readFailed: false,
      busyAt,
    });
  }
  return now;
}

/** The findings of the store checks and the stall check, with the keys whose check could not run. */
async function findings(
  ctx: AuditCtx,
  panes: Map<string, PaneRead | null>,
  sessions: readonly SessionRow[],
) {
  const { store } = ctx;
  const now = ctx.life.clock.now();
  const out: Finding[] = [];
  const kept = new Set<string>();
  const stall: StallPass = { checkedAt: null };
  const runs: [string, () => void | Promise<void>][] = [
    [
      "ready-no-engineer",
      async () => {
        const ready = await readyNoEngineer(ctx, now);
        if (ready === null) return;
        const { card } = ready;
        const projects = [ready.project];
        const tl = store
          .runningSessions()
          .find((r) => r.role === "tl" && r.project !== null && projects.includes(r.project));
        out.push({
          key: `ready-no-engineer:${card}`,
          kind: "ready-no-engineer",
          session: null,
          card,
          owner: tl === undefined ? "owner" : `tl:${tl.project}`,
          projects,
          also: ALSO_RECIPIENTS,
        });
      },
    ],
    [
      "idle-slot",
      () => {
        const detail = idleSlot(store, ctx.config, now);
        if (detail === null) return;
        out.push({
          key: "idle-slot",
          kind: "idle-slot",
          session: null,
          card: null,
          owner: "em",
          detail,
        });
      },
    ],
    [
      "owner-need-open",
      () => {
        for (const n of unmetOwnerNeeds(store)) {
          if (now - n.at < OWNER_NEED_MS || suppressedNeed(store, n)) continue;
          const minutes = Math.floor((now - n.at) / MINUTE_MS);
          out.push({
            key: `owner-need-open:${n.id}`,
            kind: "owner-need-open",
            session: null,
            // The tick parks a card that holds a need, so a card here would count as settled.
            card: null,
            subject: `${n.card} need ${n.id}`,
            owner: "em",
            detail: `${n.card} has waited ${minutes} minutes for the owner: ${n.what}`,
            // The age grows each pass; the need text is the state, so the resend time decides.
            state: n.what,
          });
        }
      },
    ],
    [
      "blocked-no-ask",
      () => {
        for (const s of blockedNoAsk(store, now))
          out.push({
            key: `blocked-no-ask:${s.session_id}`,
            kind: "blocked-no-ask",
            session: s.session_id,
            card: s.card_id,
            owner: ownerOfSession(store, s.role, s.project),
          });
      },
    ],
    [
      "stale-message",
      () => {
        for (const m of staleMessage(store, now))
          out.push({
            key: `stale-message:${m.session?.session_id ?? m.to}`,
            kind: "stale-message",
            session: m.session?.session_id ?? null,
            card: null,
            owner:
              m.session !== null
                ? ownerOfSession(store, m.session.role, m.session.project)
                : m.to === "em"
                  ? "owner"
                  : "em",
          });
      },
    ],
    [
      "ask-unanswered",
      () => {
        const tls = store.runningSessions().filter((s) => s.role === "tl");
        for (const m of store.unansweredAsksTo("em", now - ASK_UNANSWERED_MS)) {
          const tl = tls.find((s) => s.session_id === m.from_addr);
          const name = m.from_addr.startsWith("tl:") ? m.from_addr : tl?.name;
          if (name === undefined) continue;
          out.push({
            key: `ask-unanswered:${m.id}`,
            kind: "ask-unanswered",
            session: null,
            card: m.card_id ?? null,
            owner: "owner",
            detail: `${name} waits on ask ${m.id}: ${m.text.slice(0, 80)}`,
          });
        }
        out.push(...tlAskFindings(store, tls, now));
      },
    ],
    [
      "retry-loop",
      () => {
        for (const r of retryLoops(store, sessions))
          out.push({
            key: `retry-loop:${r.session.session_id}:${r.command}`,
            kind: "retry-loop",
            session: r.session.session_id,
            card: r.card,
            owner: ownerOfSession(store, r.session.role, r.session.project),
            detail: `${r.command} failed ${LOOP_FAILURES} times in a row: ${r.line}`,
            state: String(r.state),
          });
      },
    ],
    [
      "long-wait",
      () => {
        for (const s of sessions) {
          const total = s.wait_total_minutes ?? 0;
          if (s.role !== "engineer" || s.wait_total_reason == null || total <= LONG_WAIT_MINUTES)
            continue;
          out.push({
            key: `long-wait:${s.session_id}:${hashOf(s.wait_total_reason)}`,
            kind: "long-wait",
            session: s.session_id,
            card: s.card_id,
            owner: s.project === null ? "em" : `tl:${s.project}`,
            detail: `waits for "${s.wait_total_reason.slice(0, 120)}" for ${Math.floor(total / 60)}h${String(total % 60).padStart(2, "0")}m in total`,
            state: "long-wait",
          });
        }
      },
    ],
    [
      "panes",
      () => {
        stall.checkedAt = recordPanes(ctx, sessions, panes);
      },
    ],
  ];
  let complete = true;
  for (const [name, run] of runs) {
    try {
      await run();
    } catch (e) {
      complete = false;
      recordError(ctx, "", null, "row", `audit ${name}: ${messageOf(e)}`);
    }
  }
  return { out, kept, complete, stall };
}

/** True when a pane showed the trust prompt of its own folder and got the answer "Yes" this pass. */
async function trustCleared(ctx: AuditCtx, row: SessionRow, pane: PaneRead): Promise<boolean> {
  if (!trustPromptShown(pane.lines)) return false;
  const runner = runnerOf(row, ctx.life);
  const ref = refOf(row);
  const folders = [row.cwd, row.clone_root].filter((f): f is string => typeof f === "string");
  const read = async (): Promise<readonly string[] | null> => {
    const res = await runner.pane(ref, PANE_LINES);
    return res.ok ? paneRead(res.value).lines : null;
  };
  const result = await clearTrustPrompt(
    runner,
    ref,
    row.session_id,
    pane.hash,
    pane.lines,
    folders,
    read,
  );
  if (result !== "sent") return false;
  ctx.store.appendEvent("tick.trust-prompt-cleared", { session: row.session_id });
  return true;
}

/** Records an unsure verdict without delivering its untrusted reason or pane. */
function logUnsure(ctx: AuditCtx, row: SessionRow, pane: PaneRead, capped: boolean): void {
  try {
    ctx.store.appendEvent("audit.triage-unsure", {
      session: row.session_id,
      role: row.role,
      verdict: "unsure",
      reason: capped ? "triage cap" : "other",
      pane_hash: pane.hash,
    });
  } catch {
    recordError(ctx, "", null, "row", "audit triage unsure diagnostic failed");
  }
}

/**
 * The triage finding of a session: its state and reason make the wake text. Its resend state is
 * the state word alone, so a reworded reason is not a new state.
 */
function triageFinding(ctx: AuditCtx, row: SessionRow, state: string, reason: string): Finding {
  return {
    key: `triage:${row.session_id}`,
    kind: "triage",
    session: row.session_id,
    card: row.card_id,
    owner: ownerOfSession(ctx.store, row.role, row.project),
    detail: `triage says ${state}: ${reason}`,
    state,
  };
}

/**
 * The triage findings of the running sessions whose pane was read and that no code check
 * flagged. Each session goes through, in order: the trust-prompt clear; the idle gate; the
 * known-state rules; the known-screen rules, which give a finding with no call; the verdict
 * stored for its pane hash. The sessions left go to the model in one call. A throw is a
 * `tick.error` and leaves the other sessions their turn. `working` gets each session judged
 * working this pass, by a stored or a new verdict.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: keep each session's steps and error isolation together.
async function triaged(
  ctx: AuditCtx,
  sessions: readonly SessionRow[],
  panes: Map<string, PaneRead | null>,
  found: readonly Finding[],
  working: Set<string>,
): Promise<Finding[]> {
  const out: Finding[] = [];
  const flagged = new Set(found.map((f) => f.session));
  try {
    ctx.store.forgetTriage(sessions.map((r) => r.session_id));
  } catch (e) {
    recordError(ctx, "", null, "row", `audit triage forget: ${messageOf(e)}`);
  }
  const now = ctx.life.clock.now();
  const off = tickTriage(ctx.config).dailyCap === 0;
  const asked: { entry: TriageEntry; pane: PaneRead }[] = [];
  for (const row of sessions) {
    const pane = panes.get(row.session_id) ?? null;
    if (pane === null || flagged.has(row.session_id)) continue;
    try {
      if (ctx.calls?.ended() !== true && (await trustCleared(ctx, row, pane))) continue;
      // A cap of 0 turns triage off: no stored verdict, known screen or call.
      if (off) continue;
      if (!idle(ctx.store.auditStall(row.session_id), pane, now)) continue;
      if (knownState(ctx.store, row)) continue;
      const screen = knownScreen(pane.lines, pane.draft);
      if (screen !== null) {
        out.push(triageFinding(ctx, row, screen.state, screen.reason));
        continue;
      }
      const hash = hashOf(triageText(pane.lines));
      const stored = storedTriage(ctx, row.session_id, hash);
      if (stored === undefined) asked.push({ entry: { row, hash, lines: pane.lines }, pane });
      else if (stored?.state === "unsure") logUnsure(ctx, row, pane, false);
      else if (stored === null) working.add(row.session_id);
      else out.push(triageFinding(ctx, row, stored.state, stored.reason));
    } catch (e) {
      recordError(ctx, "", null, "row", `audit triage ${row.session_id}: ${messageOf(e)}`);
    }
  }
  if (asked.length === 0 || ctx.calls?.ended() === true) return out;
  try {
    const verdicts = await triageBatch(
      ctx,
      asked.map((a) => a.entry),
    );
    for (const { entry, pane } of asked) {
      const verdict = verdicts.get(entry.row.session_id);
      if (verdict === null) working.add(entry.row.session_id);
      if (verdict === undefined || verdict === null) continue;
      if (verdict.state === "unsure") logUnsure(ctx, entry.row, pane, verdict.capped === true);
      else out.push(triageFinding(ctx, entry.row, verdict.state, verdict.reason));
    }
  } catch (e) {
    recordError(ctx, "", null, "row", `audit triage: ${messageOf(e)}`);
  }
  return out;
}

/**
 * Keeps the owner need of a stuck chief of staff in step with this pass. Where it is the only
 * standing session, a triage finding "asking" or "stuck" on `em` opens the need. A working
 * verdict closes a need that a verdict opened, and an ack since the wake cap closes a need that the cap opened; no running
 * `em` closes any need.
 */
export function keepCosStuck(
  ctx: Pick<AuditCtx, "store" | "config">,
  sessions: readonly SessionRow[],
  out: readonly Finding[],
  working: ReadonlySet<string>,
): void {
  const em = sessions.find((r) => r.role === "em");
  if (em === undefined) {
    closeCosStuck(ctx.store, "the chief of staff session ended");
    return;
  }
  if (working.has(em.session_id))
    closeCosStuck(ctx.store, "the chief of staff is working", ["triage"]);
  const cappedAt = ctx.store.wakeCappedAt(em.session_id);
  if (cappedAt === null || ctx.store.hasAckSince(ownedBy(em), cappedAt))
    closeCosStuck(ctx.store, "the chief of staff acked a message", ["wake-cap"]);
  if (!chiefAlone(ctx.config)) return;
  const f = out.find(
    (x) =>
      x.kind === "triage" &&
      x.session === em.session_id &&
      (x.state === "asking" || x.state === "stuck"),
  );
  if (f !== undefined)
    openCosStuck(ctx.store, em, "triage", (f.detail ?? "").replace(/^triage says \w+: /, ""));
}

/** The state of a finding: its latest block reason, else its own detail; empty when it has none. */
function stateOf(ctx: AuditCtx, found: Finding): string {
  if (found.state !== undefined) return found.state;
  // A blocked-no-ask finding always names its session.
  if (found.kind === "blocked-no-ask" && found.card !== null && found.session !== null) {
    const match = { card: found.card, session: found.session };
    const last = ctx.store.eventWhere("card.blocked", match, "newest");
    return String(last?.data.reason ?? "");
  }
  return found.detail ?? "";
}

/** The start of a finding's wake text: its kind and subject, the same for every state. */
function alertPrefix(ctx: AuditCtx, found: Finding): string {
  const row = found.session === null ? null : ctx.store.getSession(found.session);
  const subject = row?.name ?? found.card ?? found.session ?? found.subject;
  return `devd audit: ${found.kind}${subject == null ? "" : ` (${subject})`}: `;
}

/** The text of the wake a finding sends. */
function alertText(ctx: AuditCtx, found: Finding): string {
  return `${alertPrefix(ctx, found)}${found.detail ?? DETAIL[found.kind]}`.replace(FRAME_CHARS, "");
}

/** The sends of one pass. */
type PassTally = { started: number; delivered: number; refused: number };

/** True when the finding is to be sent now: its state is not the one already sent. */
function isDue(ctx: AuditCtx, found: Finding): boolean {
  return [undefined, ...(found.also ?? [])].some(
    (to) => !alarmHolds(ctx.store, alarmOf(ctx, found, to)),
  );
}

/** The recipients that get a copy of a finding besides its owner; each has an alarm of its own. */
const ALSO_RECIPIENTS: readonly string[] = ["em"];

/** The alarm subject of a finding for one recipient: the key for the owner, else the key and the address. */
const subjectOf = (key: string, to?: string): string => (to === undefined ? key : `${key}>${to}`);

/** The alarm of a finding for one recipient: its message kind, its subject and its state. */
function alarmOf(ctx: AuditCtx, found: Finding, to?: string) {
  return {
    kind: alarmKindOf(found.kind),
    subject: subjectOf(found.key, to),
    state: stateOf(ctx, found),
  };
}

/** What the pane record step of one pass saw: its clock time. */
type StallPass = { checkedAt: number | null };

/**
 * Records the counts of one completed pass, with no findings too; no finding text enters the
 * event. `checked_at` is the clock time of the pane record step, null when it did not run.
 */
function recordPass(
  ctx: AuditCtx,
  queue: readonly Finding[],
  due: number,
  t: PassTally,
  stall: StallPass,
): void {
  try {
    const queued: Record<string, number> = {};
    for (const f of queue) queued[f.kind] = (queued[f.kind] ?? 0) + 1;
    ctx.store.appendEvent("audit.pass", {
      queued,
      due,
      ...t,
      checked_at: stall.checkedAt,
    });
  } catch {
    // A pass note that cannot be written is only a missing note.
  }
}

/**
 * The project of a card that no session names: the only project of its connection, else the one
 * whose tracker project holds the card. Null when the tracker does not say.
 */
async function projectOfCard(
  ctx: AuditCtx,
  card: string,
  candidates: readonly string[],
): Promise<string | null> {
  if (candidates.length === 1) return candidates[0] ?? null;
  if (ctx.tracker === undefined || ctx.env === undefined) return null;
  const holders: string[] = [];
  for (const name of candidates) {
    const open = openConnection(ctx.config, name, ctx.env, ctx.tracker);
    if (!open.ok) continue;
    const found = await open.value.tracker.cardProject(trackerId(card));
    const own = ctx.config.projects?.[name]?.tracker_project;
    if (found.ok && found.value !== null && found.value.id === own) holders.push(name);
  }
  return holders.length === 1 ? (holders[0] ?? null) : null;
}

/** A finding of a card with a known project is the blocker of that card, with no message. */
async function asBlocker(ctx: AuditCtx, found: Finding, text: string): Promise<boolean> {
  if (!BLOCKER_FINDINGS.has(found.kind) || found.card === null) return false;
  const project =
    (found.session === null ? null : ctx.store.getSession(found.session)?.project) ??
    projectOfCardSession(ctx.store, found.card) ??
    (await projectOfCard(ctx, found.card, found.projects ?? []));
  return openFindingBlocker(ctx.store, project, {
    card: found.card,
    cause: `audit-${found.kind}`,
    detail: text,
    check: { kind: "audit-recovered", key: found.key },
  });
}

/**
 * Sends a finding when its state is new: the owner gets the message, and each `also` recipient a
 * copy, in one transaction with the alarm state. True when a message was stored.
 */
export async function deliver(ctx: AuditCtx, found: Finding): Promise<boolean> {
  const hash = stateOf(ctx, found);
  const text = alertText(ctx, found);
  if (await asBlocker(ctx, found, text)) {
    ctx.store.saveAuditSent(found.key, hash, ctx.life.clock.now());
    return false;
  }
  const message = (to: string): AlarmMessage => ({
    type: "message",
    from: "devd",
    to,
    text,
    kind: auditKind(found.kind, to),
  });
  // The alarm of each recipient and the sent record are one write: a crash keeps all or none.
  return ctx.store.atomicallyNow(() => {
    let sent = false;
    for (const to of [undefined, ...(found.also ?? [])]) {
      const id = sendAlarm(
        ctx.store,
        alarmOf(ctx, found, to),
        message(to === undefined ? found.owner : to),
      );
      sent ||= id !== null;
    }
    ctx.store.saveAuditSent(found.key, hash, ctx.life.clock.now());
    return sent;
  });
}

/** Sends each finding of the queue whose state is new; a failed send is a `tick.error` and the loop goes on. */
async function sendDue(ctx: AuditCtx, queue: readonly Finding[]): Promise<PassTally> {
  const tally = { started: 0, delivered: 0, refused: 0 };
  for (const f of queue) {
    try {
      if (!isDue(ctx, f)) continue;
      tally.started++;
      if (await deliver(ctx, f)) tally.delivered++;
    } catch (e) {
      recordError(ctx, "", null, "row", `audit ${f.key}: ${messageOf(e)}`);
    }
  }
  return tally;
}

/**
 * Runs the audit in code and wakes the owner of each finding. A finding is sent when its
 * state (the block reason, or the triage state word) is not the state of its last send; age never
 * sends it. A failed send writes no state, so it is retried next pass. A key whose check recovered
 * is forgotten and its alarm state ends; a triage key is forgotten
 * only on a working verdict or when its session ends. A throw is a `tick.error`.
 */
export async function runAudit(
  ctx: AuditCtx,
  bound: Bound = boundOf(ctx.calls),
): Promise<Finding[]> {
  const { store } = ctx;
  let sessions: SessionRow[] = [];
  let panes = new Map<string, PaneRead | null>();
  try {
    sessions = store.runningSessions().filter((r) => ["engineer", "tl", "em"].includes(r.role));
    panes = await readPanes(ctx, sessions, bound);
    store.forgetAuditStalls(sessions.map((r) => r.session_id));
  } catch (e) {
    recordError(ctx, "", null, "row", `audit panes: ${messageOf(e)}`);
    return [];
  }
  let found: Awaited<ReturnType<typeof findings>>;
  try {
    found = await findings(ctx, panes, sessions);
  } catch (e) {
    recordError(ctx, "", null, "row", `audit: ${messageOf(e)}`);
    return [];
  }
  try {
    await markStuckSessions(ctx, sessions, panes);
  } catch (e) {
    recordError(ctx, "", null, "row", `audit stuck sessions: ${messageOf(e)}`);
  }
  try {
    await retireIdleStanding(ctx, ctx.life.clock.now());
  } catch (e) {
    recordError(ctx, "", null, "row", `audit standing retire: ${messageOf(e)}`);
  }
  const working = new Set<string>();
  if (found.complete) found.out.push(...(await triaged(ctx, sessions, panes, found.out, working)));
  try {
    keepCosStuck(ctx, sessions, found.out, working);
  } catch (e) {
    recordError(ctx, "", null, "row", `audit chief of staff need: ${messageOf(e)}`);
  }
  // A pass with no triage verdict keeps the triage record of a running session; only a working
  // verdict or the end of the session forgets it.
  const triageKept = sessions
    .filter((r) => !working.has(r.session_id))
    .map((r) => `triage:${r.session_id}`);
  try {
    if (found.complete)
      // A finding that is gone ends its alarm state, so the same finding later is a new state.
      // The forgotten record and the ended states are one write.
      store.atomicallyNow(() => {
        const gone = store.forgetAuditSent([
          ...found.out.map((f) => f.key),
          ...found.kept,
          ...triageKept,
        ]);
        for (const key of gone)
          for (const finding of Object.keys(AUDIT_MESSAGE_KIND))
            for (const to of [undefined, ...ALSO_RECIPIENTS])
              clearAlarm(store, alarmKindOf(finding), subjectOf(key, to));
      });
  } catch (e) {
    recordError(ctx, "", null, "row", `audit forget: ${messageOf(e)}`);
  }
  // A finding of a live session goes first, then one never sent, then the oldest send. A refused send
  // ends the pass's sends and leaves one deferral event; no record is saved for the refused finding.
  const LIVE = new Set<FindingKind>(["retry-loop"]);
  const rank = (found: Finding): [number, number, number] => {
    const sent = store.auditSent(found.key);
    return [LIVE.has(found.kind) ? 0 : 1, sent === null ? 0 : 1, sent?.sentAt ?? 0];
  };
  // A card that a park or an open standing decision already holds on purpose gets no line.
  const settled = settledCards(store, ctx.env, ctx.life.clock.now());
  const queue = found.out
    .filter((f) => {
      const card = cardOfFinding(f, store);
      return card === null || !settled.has(card);
    })
    .map((f, i) => ({ f, i, r: rank(f) }))
    .sort((a, b) => a.r[0] - b.r[0] || a.r[1] - b.r[1] || a.r[2] - b.r[2] || a.i - b.i)
    .map((x) => x.f);
  const due = queue.filter((f) => isDue(ctx, f)).length;
  const tally = await sendDue(ctx, queue);
  recordPass(ctx, queue, due, tally, found.stall);
  return found.out;
}
