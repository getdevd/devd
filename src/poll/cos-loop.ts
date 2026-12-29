import type { Clock } from "../core/clock.ts";
import {
  type Config,
  chiefOfStaffLoopMinutes,
  emDigestAt,
  emTimezone,
  standaloneInstall,
} from "../core/config.ts";
import { unmetOwnerNeeds } from "../core/owner-need.ts";
import type { MessageRow, SessionRow, Store } from "../core/store.ts";
import {
  type LifecycleDeps,
  restartChiefOfStaff,
  wakeChiefOfStaff,
} from "../sessions/lifecycle.ts";
import { usesCodexSession } from "../sessions/ref.ts";
import { sessionsLock } from "../sessions/spawn.ts";
import { ownedBy } from "../sessions/target.ts";
import {
  closeClearedIncidents,
  cosFacts,
  incidentPass,
  recordIncidents,
} from "../tick/cos-incidents.ts";
import { closeCosStuck, isCosNeed, openCosStuck } from "../tick/cos-stuck.ts";
import {
  collectPage,
  localDay,
  localMinute,
  pageMessage,
  pageSince,
  settleBeforePage,
  storePage,
} from "../tick/digest-page.ts";
import {
  type CosHandoff,
  cosHandoffOf,
  cosHandoffPath,
  type IncidentState,
  readCosHandoff,
  writeCosHandoff,
} from "./cos-handoff.ts";
import type { PollReport } from "./poll.ts";
import { clearStoreOutage, readStoreOutage } from "./store-outage.ts";

export type CosDeps = {
  readonly store: Store;
  readonly clock: Clock;
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Reads the config now: the interval is never kept from the start of the process. */
  readonly readConfig: () => Config;
  readonly life: LifecycleDeps;
  /** False when the tracker of a project could not be read in this poll pass. */
  readonly trackerOk: boolean;
  /**
   * Starts the first session at em, as `devd spawn em` does, with `prompt` as its first message.
   * Returns the warnings. Absent: a missing session is not started.
   */
  readonly startChiefOfStaff?: ((prompt: string) => Promise<string[]>) | undefined;
};

const MINUTE_MS = 60_000;

/** How long a wake may stay refused, with a decision waiting, before the owner is asked. */
const REFUSED_WAKE_MS = 15 * MINUTE_MS;

/**
 * True for a refusal that has its own cause: a busy session works, and a session that waits for
 * its usage limit has its own notice. The reasons come from `typeIntoRow`.
 */
const selfExplaining = (refused: string): boolean =>
  refused === "session is busy" || refused.includes("usage limit");

/**
 * Keeps the owner request of a wake that stays refused. It opens when the oldest decision that
 * waits is `REFUSED_WAKE_MS` old and the refusal is not a busy or limited session; it closes when
 * the wake was typed or nothing waits.
 */
function keepRefusedWake(
  deps: CosDeps,
  em: SessionRow,
  waiting: { readonly since: number } | null,
  woken: { readonly typed: boolean; readonly refused: string | null },
  now: number,
): void {
  const { store } = deps;
  if (waiting === null || woken.typed) {
    closeCosStuck(store, "the chief of staff can be woken", ["wake-refused"]);
    return;
  }
  if (woken.refused === null) return;
  // `refusalText` adds the path of the screen file to the reason; the owner needs the reason only.
  const why = woken.refused.replace(/ \(pane capture: [^)]*\)$/, "");
  if (selfExplaining(why) || now - waiting.since < REFUSED_WAKE_MS) return;
  openCosStuck(store, em, "wake-refused", `devd cannot wake it: ${why}`);
}

/** False when the poll step gave no report, or a project's tracker could not be read in it. */
export function trackerReadable(report: PollReport | null): boolean {
  return report?.projects.every((r) => r.kind === "read") === true;
}

/** The first prompt of a restarted session: where its handoff is. */
const restartPrompt = (home: string): string =>
  `You were restarted. Read ${cosHandoffPath(home)} for the time of your last loop, the last digest, your inbox cursor, the open owner needs and the open incidents. Then run devd inbox and carry on with the audit loop.`;

/**
 * True at the first pass at or after the digest time of the local day when no digest was stored
 * on that local day. A late pass, after HQ was down, still stores it once.
 */
function digestDue(store: Store, config: Config, now: number): boolean {
  const zone = emTimezone(config);
  const [h = "0", m = "0"] = emDigestAt(config).split(":");
  if (localMinute(now, zone) < Number(h) * 60 + Number(m)) return false;
  const last = store.eventWhere("owner.push-class", { push_kind: "digest" }, "newest");
  return last === null || localDay(last.at, zone) !== localDay(now, zone);
}

/**
 * Stores the digest of the day: the page in the folder `digests` of the devd home and a message to
 * the owner of at most 3 lines. It is stored also when nothing changed. A live chief of staff that
 * runs Claude on HQ also gets one message with the path of the page, to publish it as a private
 * artifact; with another tool, with no session or a gone one, nothing more is sent.
 * Returns the message id.
 */
function storeDigest(deps: CosDeps, config: Config, now: number, em: SessionRow | null): number {
  const { store } = deps;
  settleBeforePage(store, config);
  const page = collectPage(store, config, deps.env, now, pageSince(store, config, now));
  const path = storePage(deps.home, page);
  return store.atomically(() => {
    const id = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em",
      to: "owner",
      text: pageMessage(page, path),
      class: "SUMMARY",
      push_kind: "digest",
    });
    if (em !== null && em.status !== "gone" && em.machine === "hq" && !usesCodexSession(em))
      store.addMessage({
        kind: "page-publish",
        type: "message",
        from: "devd",
        to: "em",
        text: `Publish this digest page, then give the owner the link in one line. If publishing fails, say so in one line with the path: ${path}`,
      });
    if (page.warnDue) store.appendEvent("usage.warned", { week_start: page.weekStart });
    // The window of `devd digest` starts at the newest `digest.sent`; the page has no text lines.
    store.appendEvent("digest.sent", { lines: [], message: id });
    return id;
  });
}

/** Restarts the gone chief of staff; the handoff is written first. Returns the warnings. */
async function keepAlive(
  deps: CosDeps,
  em: SessionRow,
  state: CosHandoff | null,
  incidentState: Record<string, IncidentState>,
  digestId: number | null,
): Promise<string[]> {
  const { store, clock, home } = deps;
  const last = store.newestEventOfKind("cos.loop");
  writeCosHandoff(
    home,
    cosHandoffOf(store, em, {
      loopAt: last?.at ?? state?.loop_at ?? null,
      digestId: digestId ?? state?.digest_id ?? null,
      incidents: state?.incidents ?? [],
      state: incidentState,
    }),
  );
  const lock = await sessionsLock(deps.life);
  if (!lock.ok) return [`chief of staff not restarted: ${lock.error}`];
  try {
    const res = await restartChiefOfStaff(em, restartPrompt(home), deps.life, deps.env);
    if (res.resumed) {
      // What the session acked before it went is read: no inbox row at or below the cursor stays.
      const cursor = readCosHandoff(home)?.inbox_cursor ?? 0;
      const stale = store
        .pendingMessages(ownedBy(em))
        .filter((m) => m.id <= cursor)
        .map((m) => m.id);
      if (stale.length > 0) store.ackMessages(stale, ownedBy(em));
      store.appendEvent("cos.restarted", { session: em.session_id, at: clock.now() });
    }
    return res.warnings;
  } finally {
    lock.value.release();
  }
}

/**
 * Types `audit loop` into the pane of the chief of staff, under the sessions lock. Returns whether
 * it was typed, and the warnings; a refused wake is tried again on the next pass.
 */
async function wake(
  deps: CosDeps,
  em: SessionRow,
): Promise<{
  readonly typed: boolean;
  readonly refused: string | null;
  readonly warnings: string[];
}> {
  const lock = await sessionsLock(deps.life);
  if (!lock.ok)
    return { typed: false, refused: null, warnings: [`chief of staff not woken: ${lock.error}`] };
  try {
    const refused = await wakeChiefOfStaff(em, deps.life);
    return refused === null
      ? { typed: true, refused: null, warnings: [] }
      : {
          typed: false,
          refused,
          warnings: [`wake of the chief of staff refused: ${refused}`],
        };
  } finally {
    lock.value.release();
  }
}

/**
 * Detects the incidents of this pass and records each one that is due: an event and an owner
 * item, never a line in a pane. Returns the incident state to keep and the names that hold now.
 * The count of failed store opens is read from its file; the caller clears it once the pass has
 * recorded and kept its state, so a failed write does not lose the outage.
 */
function detectIncidents(
  deps: CosDeps,
  saved: CosHandoff | null,
  now: number,
): { readonly state: Record<string, IncidentState>; readonly open: string[] } {
  const { store, home } = deps;
  const outage = readStoreOutage(home);
  const config = deps.readConfig();
  const intervalMs = chiefOfStaffLoopMinutes(config) * MINUTE_MS;
  const pass = incidentPass(
    cosFacts(store, config, deps.trackerOk, outage?.polls ?? 0),
    saved?.incident_state ?? {},
    now,
    intervalMs,
  );
  closeClearedIncidents(store, pass.open, now);
  recordIncidents(store, pass.raised, now);
  return { state: pass.state, open: pass.open };
}

/** The classes of a message to the chief of staff that need its decision. */
const DECISION_CLASSES: ReadonlySet<string> = new Set(["owner-decision", "owner-finding"]);

/** True for a message that a session sent; a notice that devd wrote itself carries its own kind. */
const fromSession = (m: MessageRow): boolean =>
  m.message_kind === undefined || m.message_kind === "session-tell";

/**
 * True for a message that devd wrote and that gives work to the chief of staff: a blocker that
 * moved to it and is still open, or the page that it must publish. Any other notice waits.
 */
function givesWork(store: Store, m: MessageRow): boolean {
  if (m.message_kind === "page-publish") return true;
  if (m.message_kind !== "blocker-em") return false;
  // devd writes the text of this message; it names the blocker as `blocker <id> on <card>`.
  const id = Number(/^blocker (\d+) on /.exec(m.text)?.[1]);
  const b = Number.isInteger(id) ? store.getBlocker(id) : null;
  return b !== null && b.state !== "closed" && b.owner === "em";
}

/**
 * The newest message id and owner need id that have not woken the chief of staff yet, when one
 * of them needs a decision or work: an unacked ask, an unacked message of class `owner-decision`
 * or `owner-finding`, an unacked `page-publish` message, an unacked `blocker-em` message of an
 * open blocker, or an unmet owner need. The cursors are in the newest `cos.loop` event. Any
 * other devd notice waits in the inbox for the next turn. Null: nothing new needs a turn.
 */
function decisionsWaiting(
  store: Store,
  em: SessionRow,
  last: { readonly data: Record<string, unknown> } | null,
): { message: number; need: number; since: number } | null {
  const seen = (key: string): number => {
    const v = last?.data[key];
    return typeof v === "number" ? v : 0;
  };
  const message = seen("message");
  const need = seen("need");
  const asks = store
    .pendingMessages(ownedBy(em))
    .filter(
      (m) =>
        m.id > message &&
        (m.type === "ask" ||
          (fromSession(m) && DECISION_CLASSES.has(m.message_class ?? "")) ||
          givesWork(store, m)),
    );
  // The request of a stuck chief of staff is for the owner: it never wakes the chief of staff.
  const needs = unmetOwnerNeeds(store).filter((n) => n.id > need && !isCosNeed(n));
  if (asks.length === 0 && needs.length === 0) return null;
  return {
    message: Math.max(message, ...asks.map((m) => m.id)),
    need: Math.max(need, ...needs.map((n) => n.id)),
    since: Math.min(...asks.map((m) => m.created_at), ...needs.map((n) => n.at)),
  };
}

/**
 * One poll pass of the audit loop, for the operator split only. Incidents are detected and
 * recorded first (an event and an owner item each, never typed). A gone chief of staff is started
 * again with no resume cap; on a one-machine install a missing one is started once. A live one gets `audit loop` once for each new ask, decision message
 * or owner need, and never on a timer; the wake ends with the `cos.loop` event (the cursors) and
 * the handoff file. The digest of the day is stored with no turn. Returns warnings.
 */
export async function chiefOfStaffPass(deps: CosDeps): Promise<string[]> {
  if (!deps.store.operatorOn) {
    clearStoreOutage(deps.home);
    return [];
  }
  const warnings = await auditPass(deps);
  // Reached only when the incidents were recorded and their state was written to the handoff.
  clearStoreOutage(deps.home);
  return warnings;
}

/** No session is woken, but the incident state is kept so that no incident repeats on each pass. */
function keepIncidentState(
  deps: CosDeps,
  em: SessionRow | null,
  saved: CosHandoff | null,
  incidents: { readonly state: Record<string, IncidentState>; readonly open: string[] },
  digestId: number | null,
): void {
  writeCosHandoff(
    deps.home,
    cosHandoffOf(deps.store, em, {
      loopAt: saved?.loop_at ?? null,
      digestId: digestId ?? saved?.digest_id ?? null,
      incidents: incidents.open,
      state: incidents.state,
    }),
  );
}

async function auditPass(deps: CosDeps): Promise<string[]> {
  const { store, clock, home } = deps;
  const em = store.newestSessionNamed("em");
  const saved = readCosHandoff(home);
  const now = clock.now();
  const incidents = detectIncidents(deps, saved, now);
  // The digest comes at its hour of the local day. It waits for no wake and for no session.
  const config = deps.readConfig();
  const stored = digestDue(store, config, now) ? storeDigest(deps, config, now, em) : null;
  if (em === null) {
    keepIncidentState(deps, null, saved, incidents, stored);
    // On a one-machine install no other code starts the first session at em.
    if (deps.startChiefOfStaff === undefined || !standaloneInstall(config)) return [];
    return await deps.startChiefOfStaff(restartPrompt(home));
  }
  if (em.status === "gone") {
    if (em.stopping_since === null)
      return await keepAlive(deps, em, saved, incidents.state, stored);
    keepIncidentState(deps, em, saved, incidents, stored);
    return [];
  }
  const last = store.newestEventOfKind("cos.loop");
  const waiting = decisionsWaiting(store, em, last);
  const woken =
    waiting === null ? { typed: false, refused: null, warnings: [] } : await wake(deps, em);
  keepRefusedWake(deps, em, waiting, woken, now);
  // A wake counts as done only after it was typed; a refused wake is tried on the next pass.
  const done = waiting !== null && woken.typed;
  const loopAt = now;
  const digestId = stored ?? saved?.digest_id ?? null;
  if (done && waiting !== null) store.appendEvent("cos.loop", { at: loopAt, ...waiting });
  writeCosHandoff(
    home,
    cosHandoffOf(store, em, {
      loopAt: done ? loopAt : (saved?.loop_at ?? last?.at ?? null),
      digestId,
      incidents: incidents.open,
      state: incidents.state,
    }),
  );
  return woken.warnings;
}
