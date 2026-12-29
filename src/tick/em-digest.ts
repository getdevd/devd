import { landedCardEvents, registerClaudeUsage, usageInputs } from "../cli/metrics.ts";
import type { CardStage } from "../core/card-stage.ts";
import { type Config, emDigestIntervalSeconds } from "../core/config.ts";
import { suppressedNeed } from "../core/gap.ts";
import {
  closeNeedsOfFinishedCards,
  finishedOwnerRequests,
  needsOfFinishedCards,
  ownerListNeeds,
  unmetOwnerNeeds,
  withdrawalsSince,
} from "../core/owner-need.ts";
import { inQuietHours } from "../core/quiet-hours.ts";
import {
  OWNER_RECENT_MS,
  type SessionRow,
  type Store,
  type TrackerCardRow,
} from "../core/store.ts";
import { readSpend, utcDayStart } from "../metrics/spend-read.ts";
import {
  attribute,
  inWindow,
  sessionSegments,
  type TokensPerLanded,
  tokensPerLandedCard,
  weekEnd,
  weekShare,
  weekStart,
} from "../metrics/usage.ts";
import { incidentId } from "./base-red.ts";
import { incidentNoticeIds } from "./cos-incidents.ts";
import { gapDigestLines } from "./gap.ts";
import { flaggedLandings } from "./landed-stuck.ts";

const DIGEST_PREFIX = "digest:";
const LOST_AFTER_MS = 24 * 3_600_000;
const DAY_MS = 24 * 3_600_000;

export const DIGEST_TEXT =
  'digest: a digest is due. Run devd tell owner "<digest>" --class SUMMARY --kind digest, with the block below, unchanged: send the block below as it is. ' +
  "You may add one line of your own after the block and no more.";

/**
 * The needs that are not ready, from their stored status. The tick only reads the table: it
 * never runs a check or an install, because the tick has a time budget.
 */
export function needsNotReady(store: Store): string[] {
  return store
    .allNeeds()
    .filter((n) => n.status !== "ready")
    .map((n) => `${n.repo}/${n.name} ${n.status}`);
}

const tokenCount = (n: number): string =>
  n >= 1e6 ? `${Math.round(n / 1e6)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n);

/** The unpriced models of a spend report, largest first, as `[<provider>/<model>, tokens]`. */
function unpricedModels(report: { readonly unpriced_by_model: ReadonlyMap<string, number> }) {
  return [...report.unpriced_by_model].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

const DEFAULT_WARN_PERCENT = 80;

/** The token facts of the digest: tokens per landed card of 24 hours, and the share of the week. */
export type UsageFacts = {
  readonly per_card: TokensPerLanded;
  readonly week_tokens: number;
  /** In percent; null with no `usage.weekly_limit`. */
  readonly share_percent: number | null;
  readonly warn_percent: number;
  /** True when the share is at or above the warn level. */
  readonly above: boolean;
  /** The start of this UTC week. */
  readonly week_start: number;
  /** True when the share is above the warn level and no `usage.warned` holds this week's start. */
  readonly warn_due: boolean;
};

/** The token facts, from the same sessions, turns and landings that `devd metrics` reads. */
export function usageFacts(
  store: Store,
  config: Config,
  env: Readonly<Record<string, string | undefined>>,
  now: number,
): UsageFacts {
  registerClaudeUsage(env);
  const week = weekStart(now);
  const sessions = store.listSessions();
  const { inputs, recent } = usageInputs(
    store,
    sessions,
    Math.min(week, now - DAY_MS),
    weekEnd(now),
  );
  const segments = sessionSegments(
    sessions,
    inputs.map((i) => i.turns),
  );
  const week_tokens = attribute(inWindow(segments, week, weekEnd(now))).total;
  const share_percent = weekShare(week_tokens, config.usage?.weekly_limit);
  const warn_percent = config.usage?.warn_percent ?? DEFAULT_WARN_PERCENT;
  const above = share_percent !== null && share_percent >= warn_percent;
  const warned = store
    .eventsOfKind({ since: week }, "usage.warned")
    .some((e) => e.data.week_start === week);
  return {
    per_card: tokensPerLandedCard(
      sessionSegments(sessions, recent, true),
      landedCardEvents(store, now),
      now,
    ),
    week_tokens,
    share_percent,
    warn_percent,
    above,
    week_start: week,
    warn_due: above && !warned,
  };
}

/** The usage parts of the spend line, each with its leading `; `. */
function usageParts(u: UsageFacts): string {
  const per =
    u.per_card.per_card === null
      ? "; no card landed (24 h)"
      : `; ${Math.round(u.per_card.per_card).toLocaleString("en-US")} tokens per landed card (24 h)`;
  const week =
    u.share_percent === null
      ? ""
      : `; week ${Math.round(u.share_percent)} % of limit${
          u.above ? `, above the ${u.warn_percent} % warning` : ""
        }`;
  return per + week;
}

/**
 * The spend line text. A model with no price is named, so a priced total is never read as all
 * the spend. The token facts, when given, come last.
 */
export function spendLineText(
  report: {
    readonly total_usd: number;
    readonly unpriced_by_model: ReadonlyMap<string, number>;
  },
  usage?: UsageFacts,
): string {
  const unpriced = unpricedModels(report).map(
    ([key, tokens]) => `; no price for ${key} (${tokenCount(tokens)} tokens)`,
  );
  return `Spend today: ${report.total_usd.toFixed(2)} USD${unpriced.join("")}${
    usage === undefined ? "" : usageParts(usage)
  }`;
}

/**
 * The text of a digest line as the change test reads it. The spend line drops the token count of
 * each unpriced model and the token and percent figures, which grow on each tick, and lists the
 * models by name. Other lines are as they are.
 */
export function compareKey(line: string): string {
  const head = "Spend today: ";
  if (!line.startsWith(head)) return line;
  // The token and percent figures after the models grow on each tick; they are not a change.
  const cutAt = line.search(/; (?:[\d,]+ tokens per landed card|no card landed) \(24 h\)/);
  const tail = (cutAt < 0 ? "" : line.slice(cutAt))
    .replace(/[\d,]+ tokens per landed card/, "tokens per landed card")
    .replace(/week \d+ %/, "week %");
  const body = cutAt < 0 ? line : line.slice(0, cutAt);
  const [usd = "", ...models] = body.slice(head.length).split("; no price for ");
  const names = models.map((m) => m.replace(/ \([^()]*tokens\)$/, "")).sort();
  return [usd, ...names].join("; no price for ") + tail;
}

/** The spend line of the digest: the cost of the UTC day so far, from the turn log and the price table. */
export function spendDigestLine(
  store: Store,
  config: Config,
  env: Readonly<Record<string, string | undefined>>,
  now: number,
): string {
  return spendLineText(readSpend(store, config, env, now, utcDayStart(now)).report);
}

/** One card of a digest section: its text, with the tracker title beside the id. */
export type DigestItem = {
  readonly card: string;
  readonly text: string;
};

/** The longest line of the digest, the Spend line apart. */
const LINE_MAX_CHARS = 300;
/** The longest title of a card in a line; a line over the limit is tried again with the short one. */
const TITLE_CHARS = 60;
const SHORT_TITLE_CHARS = 30;

export type OwnerDigest = {
  /** The start of the window: the newest `digest.sent`, else the start of the UTC day. */
  readonly since: number;
  /** `Digest <HH:MM UTC>`. */
  readonly header: string;
  /** Line 1 of the text: a D4 tag, the header and the exact counts. */
  readonly verdict: string;
  readonly moved: {
    readonly landed: DigestItem[];
    readonly in_review: DigestItem[];
    readonly in_progress: DigestItem[];
    /** Overrides and waivers since the last digest, with their reasons. */
    readonly changes: string[];
  };
  /** What is stuck, by who it waits on. */
  readonly stuck: { readonly engineer: DigestItem[]; readonly em: string[] };
  /** The open needs and owner requests. */
  readonly you: string[];
  readonly spend: {
    readonly usd: number;
    readonly unpriced: { readonly model: string; readonly tokens: number }[];
  };
  /** The lines after the header, in order: Moved, Stuck, You, Spend. */
  readonly lines: string[];
  /** The block: the verdict line and the lines. */
  readonly text: string;
  /** The token facts of the spend line. */
  readonly usage: UsageFacts;
  /** Records that the gap lines were named; the tick calls it when it sends the block. */
  readonly markNamed: () => void;
  /**
   * True when `lines` differ from those of the newest `digest.sent`, or none was sent, or the
   * weekly warning is due. A sender that stores the digest records `usage.warned` with
   * `usage.week_start` beside `digest.sent` when `usage.warn_due` holds.
   */
  readonly changed: boolean;
};

const REASON_CHARS = 120;
/** The reason of an act of the chief of staff, short so that both acts fit one Moved line. */
const ACT_REASON_CHARS = 60;
const REQUEST_CHARS = 120;

const cut = (text: string, n: number): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat;
};

/** What the line builders read: the store, the tracker cache and the rule for a closed card. */
type View = {
  readonly store: Store;
  readonly config: Config;
  readonly rows: readonly TrackerCardRow[];
  readonly isClosed: (card: string) => boolean;
  readonly item: (card: string, extra?: string) => DigestItem;
  /** The text with each card id of the tracker cache followed by its title. */
  readonly titled: (text: string) => string;
};

const closedStage = (stage: CardStage): boolean => stage === "done" || stage === "canceled";

function viewOf(store: Store, config: Config, titleChars: number): View {
  const rows = store.listTrackerCards();
  const rowsOf = (card: string) => rows.filter((r) => r.linear_id === card);
  const titleOf = (card: string) => cut(rowsOf(card)[0]?.title ?? "", titleChars);
  return {
    store,
    config,
    rows,
    isClosed: (card) => {
      const own = rowsOf(card);
      return own.length > 0 && own.every(() => closedStage(store.cardStage(card)));
    },
    item: (card, extra = "") => {
      const title = titleOf(card);
      const name = title === "" ? card : `${title} (${card})`;
      return { card, text: extra === "" ? name : `${name}: ${extra}` };
    },
    titled: (text) =>
      text.replace(/[A-Za-z][\w]*-\d+/g, (id, offset: number) => {
        const title = titleOf(id);
        if (title === "") return id;
        return text.slice(Math.max(0, offset - title.length - 2), offset) === `${title} (`
          ? id
          : `${title} (${id})`;
      }),
  };
}

/** You: the needs that blockers hold for the owner, and the open owner requests. */
function youOf(v: View, now: number, write: boolean): { you: string[]; notices: string[] } {
  const { store, config } = v;
  if (write) closeNeedsOfFinishedCards(store, config);
  const finished = write
    ? new Set<number>()
    : new Set(needsOfFinishedCards(store, config).map((n) => n.id));
  const needs = ownerListNeeds(store)
    .filter((n) => !suppressedNeed(store, n) && !finished.has(n.id))
    .map((n) => {
      const reply = n.reply.length > 0 ? `; reply ${n.reply.join(" or ")}` : "";
      return `${cut(v.titled(n.what), REQUEST_CHARS)} for ${v.item(n.card).text}${reply}`;
    });
  const doneRequests = new Set(finishedOwnerRequests(store, config).map((m) => m.id));
  const noticeIds = incidentNoticeIds(store);
  const open = store
    .openOwnerMessages(now - OWNER_RECENT_MS)
    .filter((m) => !doneRequests.has(m.id));
  const notices = open
    .filter((m) => noticeIds.has(m.id))
    .map((m) => `notice: ${cut(m.text, REQUEST_CHARS)}`);
  const requests = open
    .filter((m) => !noticeIds.has(m.id))
    .map((m) => {
      const text = cut(v.titled(m.text), REQUEST_CHARS);
      const named = (id: string) => text.split(/[^\w-]+/).includes(id);
      return m.card_id == null || named(m.card_id) ? text : `${text} (${v.item(m.card_id).text})`;
    });
  return { you: [...needs, ...requests], notices };
}

/** Landed: each card with a `card.landed` event after `since`, once, oldest first. */
function landedOf(v: View, since: number): DigestItem[] {
  const landed: DigestItem[] = [];
  for (const e of v.store.eventsOfKind({ since }, "card.landed")) {
    const card = e.data.card;
    if (typeof card !== "string" || e.at <= since || landed.some((l) => l.card === card)) continue;
    landed.push(v.item(card));
  }
  return landed;
}

const isLive = (s: SessionRow): boolean =>
  (s.status === "running" || s.status === "waiting-in-hook") && !s.wait_reason;

/** The reason an Engineer session that is not live is not working: as stored, cut short. */
function whyStopped(s: SessionRow): string {
  const why =
    s.wait_reason ||
    s.stop_reason ||
    (s.status === "unreachable" ? "unreachable" : `exited: ${s.exit_reason ?? "none"}`);
  return cut(why, REASON_CHARS);
}

/**
 * The cards in progress and the cards stopped, from the Engineer sessions and the tracker
 * state. A card closed in the tracker is on neither; a card with an unmet owner need is only
 * on You. A landed card that the tick flagged, with no live session and no Done mark, waits on
 * the EM, who starts the verifier.
 */
function workOf(v: View): {
  inProgress: DigestItem[];
  engineer: DigestItem[];
  unverified: DigestItem[];
} {
  const held = new Set(unmetOwnerNeeds(v.store).map((n) => n.card));
  const byCard = new Map<string, SessionRow[]>();
  for (const s of v.store.listSessions()) {
    if (s.role !== "engineer" || s.verifier === true || s.card_id === null) continue;
    byCard.set(s.card_id, [...(byCard.get(s.card_id) ?? []), s]);
  }
  const inProgress: DigestItem[] = [];
  const engineer: DigestItem[] = [];
  for (const [card, sessions] of byCard) {
    if (v.isClosed(card) || held.has(card)) continue;
    const newest = sessions.at(-1);
    if (sessions.some(isLive)) inProgress.push(v.item(card));
    else if (newest !== undefined && newest.exit_reason !== "done")
      engineer.push(v.item(card, whyStopped(newest)));
  }
  const unverified = flaggedLandings(v.store, v.config, Object.keys(v.config.connections ?? {}))
    .filter((c) => !v.isClosed(c) && !held.has(c) && !engineer.some((s) => s.card === c))
    .map((c) => v.item(c, "landed with no live verifier"));
  return { inProgress, engineer, unverified };
}

/** The cards in review: the tracker cache rows of cards whose own stage is `in_review`. */
function inReviewOf(v: View): DigestItem[] {
  const seen = new Set<string>();
  const out: DigestItem[] = [];
  for (const r of v.store.trackerCardsAt("in_review")) {
    if (seen.has(r.linear_id)) continue;
    seen.add(r.linear_id);
    out.push(v.item(r.linear_id));
  }
  return out;
}

/**
 * The acts of the chief of staff after `since`, each with its reason: a stop of a session, and a
 * repair card it named for a red main.
 */
function chiefActsOf(v: View, since: number): string[] {
  const stops = v.store
    .eventsOfKind({ since }, "session.stop-reason")
    .filter((e) => e.at > since && v.store.getSession(String(e.data.actor))?.role === "em")
    .map(
      (e) =>
        `chief of staff stopped ${String(e.data.session)}: ${cut(String(e.data.reason ?? "no reason given"), ACT_REASON_CHARS)}`,
    );
  const repairs = v.store
    .eventsOfKind({ since }, "red-main.repair")
    .filter((e) => e.at > since && e.data.caller === "chief-of-staff")
    .map(
      (e) =>
        `chief of staff named ${v.item(String(e.data.card)).text} as repair card: ${cut(String(e.data.reason ?? "no reason given"), ACT_REASON_CHARS)}`,
    );
  return [...stops, ...repairs];
}

/** Overrides and waivers after `since`, each with its reason, then the acts of the chief of staff. */
function overridesOf(v: View, since: number): string[] {
  const overrides = v.store
    .eventsOfKind({ since }, "card.override", "pmv.waived")
    .filter((e) => e.at > since)
    .map((e) => {
      const what = e.kind === "card.override" ? "override" : "waiver";
      const card = typeof e.data.card === "string" ? ` on ${v.item(e.data.card).text}` : "";
      return `${what}${card}: ${cut(String(e.data.reason ?? "no reason given"), REASON_CHARS)}`;
    });
  return [...overrides, ...chiefActsOf(v, since)];
}

/** The most withdrawal lines one digest shows; the rest is a count. */
const WITHDRAWN_MAX = 10;
const WHAT_CHARS = 80;

/**
 * One line for each need that a tech lead withdrew after `since`: what was asked, the card and
 * the reason. Not a need of the owner. At most `WITHDRAWN_MAX` lines, then the count of the rest.
 */
function withdrawnOf(v: View, since: number): string[] {
  const all = withdrawalsSince(v.store, since);
  const lines = all.slice(0, WITHDRAWN_MAX).map((w) => {
    const line = `Withdrawn by the tech lead, not a yes of the owner: "${cut(w.need.what, WHAT_CHARS)}" on ${v.item(w.need.card).text}: ${cut(w.reason, REASON_CHARS)}`;
    return line.length > LINE_MAX_CHARS ? `${line.slice(0, LINE_MAX_CHARS - 1)}…` : line;
  });
  const rest = all.length - lines.length;
  return rest > 0 ? [...lines, `and ${rest} more withdrawn owner needs.`] : lines;
}

/** The cards that landed after `since` whose latest verdict since the newest landing is PASS. */
function verifiedCount(v: View, landed: readonly DigestItem[]): number {
  return landed.filter(
    (l) => v.store.landedEventsOfKind(l.card, "pmv.verdict").at(-1)?.data.verdict === "PASS",
  ).length;
}

/**
 * Line 1: one tag of decision D4 and exact counts. ACTION when the owner has an item, else
 * BLOCKED when a card is stuck (a stopped Engineer card or a landing with no live verifier), else SHIPPED when a landed card is verified, else FYI.
 */
function verdictLine(header: string, verified: number, you: number, stuck: number): string {
  const tag = you > 0 ? "ACTION" : stuck > 0 ? "BLOCKED" : verified > 0 ? "SHIPPED" : "FYI";
  const parts = [
    ...(verified > 0 ? [`${verified} landed and verified`] : []),
    ...(you > 0 ? [`${you} ${you === 1 ? "needs" : "need"} you`] : []),
    ...(stuck > 0 ? [`${stuck} stuck`] : []),
  ];
  return `${tag}: ${header} — ${parts.length === 0 ? "nothing needs you" : parts.join(", ")}.`;
}

type Parts = {
  readonly landed: DigestItem[];
  readonly inReview: DigestItem[];
  readonly inProgress: DigestItem[];
  readonly changes: string[];
  readonly engineer: DigestItem[];
  readonly em: string[];
  readonly you: string[];
};

type GroupName = keyof Parts;
/**
 * The groups of each headed line, in the order that a long line drops them: the last one first.
 * The acts of the chief of staff and the overrides drop last, because the owner must see them.
 */
const LINES: readonly (readonly GroupName[])[] = [
  ["changes", "landed", "inReview", "inProgress"],
  ["engineer", "em"],
  ["you"],
];

/** How many items of each group a line shows. */
type Shown = Record<GroupName, number>;

/** The first `n` of `items`, then how many more there are. */
const listed = (items: readonly string[], n: number): string => {
  const rest = items.length - n;
  return rest > 0 ? `${items.slice(0, n).join(", ")}, and ${rest} more` : items.join(", ");
};

const sentence = (label: string, parts: readonly string[]): string =>
  `${label} ${parts.length === 0 ? "nothing" : parts.join("; ")}.`;

/** The three headed lines, each group showing the number of items that `shown` gives. */
function headedLines(p: Parts, shown: Shown): string[] {
  const texts = (items: readonly DigestItem[]) => items.map((i) => i.text);
  const moved: string[] = [];
  if (p.landed.length > 0)
    moved.push(`${p.landed.length} landed (${listed(texts(p.landed), shown.landed)})`);
  if (p.inReview.length > 0) moved.push(`${listed(texts(p.inReview), shown.inReview)} in review`);
  if (p.inProgress.length > 0)
    moved.push(`${listed(texts(p.inProgress), shown.inProgress)} in progress`);
  if (p.changes.length > 0) moved.push(listed(p.changes, shown.changes));
  const stuck: string[] = [];
  if (p.engineer.length > 0)
    stuck.push(`${listed(texts(p.engineer), shown.engineer)} (waits on engineer)`);
  if (p.em.length > 0) stuck.push(`${listed(p.em, shown.em)} (waits on EM)`);
  const you = p.you.length === 0 ? [] : [listed(p.you, shown.you)];
  return [sentence("Moved:", moved), sentence("Stuck:", stuck), sentence("You:", you)];
}

/** Each group starts at this many shown items; the rest is a count. */
const GROUP_ITEMS_MAX = 3;

const allShown = (p: Parts): Shown => {
  const n = (items: readonly unknown[]) => Math.min(items.length, GROUP_ITEMS_MAX);
  return {
    landed: n(p.landed),
    inReview: n(p.inReview),
    inProgress: n(p.inProgress),
    changes: n(p.changes),
    engineer: n(p.engineer),
    em: n(p.em),
    you: n(p.you),
  };
};

/**
 * The headed lines, each at most `LINE_MAX_CHARS`. A line over the limit drops shown items from
 * the end of its last group that shows more than one, and keeps at least one item of each group.
 * A line that is still over the limit is cut.
 */
function fittedLines(p: Parts): string[] {
  const shown = allShown(p);
  const out: string[] = [];
  for (const [i, groups] of LINES.entries()) {
    for (;;) {
      const line = headedLines(p, shown)[i] ?? "";
      const g = groups.findLast((name) => shown[name] > 1);
      if (line.length <= LINE_MAX_CHARS || g === undefined) {
        out.push(line.length > LINE_MAX_CHARS ? `${line.slice(0, LINE_MAX_CHARS - 1)}…` : line);
        break;
      }
      shown[g] -= 1;
    }
  }
  return out;
}

/**
 * The owner digest, built from the store and the tracker cache, and nothing else. With `write`
 * it first closes the needs of finished cards, as `devd owner-need list` does; without it
 * it writes nothing and leaves those needs out. It never sends and never records `digest.sent` or `usage.warned`. The block is
 * the header, Moved, Stuck, You and the Spend line; under overflow the groups give counts.
 */
export function buildOwnerDigest(
  store: Store,
  config: Config,
  env: Readonly<Record<string, string | undefined>>,
  now: number,
  opts: { readonly write: boolean },
): OwnerDigest {
  const previous = store.newestEventOfKind("digest.sent");
  const since = previous?.at ?? utcDayStart(now);
  const gaps = gapDigestLines(store, now);
  const { report } = readSpend(store, config, env, now, utcDayStart(now));
  const spend = {
    usd: report.total_usd,
    unpriced: unpricedModels(report).map(([model, tokens]) => ({ model, tokens })),
  };
  const header = `Digest ${new Date(now).toISOString().slice(11, 16)} UTC`;
  // The items with titles of TITLE_CHARS; when a line is over the limit, again with shorter ones.
  const gather = (titleChars: number) => {
    const v = viewOf(store, config, titleChars);
    const { you, notices } = youOf(v, now, opts.write);
    const landed = landedOf(v, since);
    const landedCards = new Set(landed.map((l) => l.card));
    const work = workOf(v);
    const inProgress = work.inProgress.filter((i) => !landedCards.has(i.card));
    const inReview = inReviewOf(v).filter(
      (i) => !landedCards.has(i.card) && !inProgress.some((p) => p.card === i.card),
    );
    const em = [
      ...store
        .openBaseRed()
        .map((r) => `main red: ${incidentId(r)}; its cards are held; no one needs to act`),
      ...work.unverified.map((i) => i.text),
      ...needsNotReady(store).map((n) => `need not ready: ${n}`),
      ...notices,
      ...gaps.lines,
    ].map((t) => cut(t, REQUEST_CHARS));
    const parts: Parts = {
      landed,
      inReview,
      inProgress,
      changes: overridesOf(v, since),
      engineer: work.engineer,
      em,
      you,
    };
    return { v, work, parts, lines: fittedLines(parts), withdrawn: withdrawnOf(v, since) };
  };
  let g = gather(TITLE_CHARS);
  if (headedLines(g.parts, allShown(g.parts)).some((l) => l.length > LINE_MAX_CHARS))
    g = gather(SHORT_TITLE_CHARS);
  const { v, work, parts, lines: headed, withdrawn } = g;
  const { you, landed, inReview, inProgress, changes, em } = parts;
  const verdict = verdictLine(
    header,
    verifiedCount(v, landed),
    you.length,
    new Set([...work.engineer, ...work.unverified].map((i) => i.card)).size,
  );
  const usage = usageFacts(store, config, env, now);
  const lines = [...headed, ...withdrawn, spendLineText(report, usage)];
  const sent = previous?.data.lines;
  const changed =
    usage.warn_due ||
    !(
      Array.isArray(sent) &&
      sent.length === lines.length &&
      sent.every((l, i) => compareKey(String(l)) === compareKey(lines[i] ?? ""))
    );
  return {
    since,
    header,
    verdict,
    moved: { landed, in_review: inReview, in_progress: inProgress, changes },
    stuck: { engineer: work.engineer, em },
    you,
    spend,
    usage,
    lines,
    text: [verdict, ...lines].join("\n"),
    markNamed: gaps.markNamed,
    changed,
  };
}

/**
 * The blockers that stay with the EM and that it must see: one the TL could not end after two
 * deliveries (answered, still failing), and one that came back and missed its deadline (a TL
 * failure). For the EM only: the owner digest block never holds them.
 */
function emBlockerText(store: Store): string {
  const lines = emBlockerLines(store);
  return lines.length === 0
    ? ""
    : `\nBlockers with you (for you, not for the owner):\n${lines.join("\n")}`;
}

export function emBlockerLines(store: Store): string[] {
  const failed = new Set(
    store.eventsOfKind("blocker.tl-failure").map((e) => Number(e.data.blocker)),
  );
  return store
    .listBlockers()
    .filter(
      (b) => b.state === "open" && b.owner === "em" && b.answer !== null && b.tl_deliveries >= 2,
    )
    .map(
      (b) =>
        `blocker ${b.id} on ${b.card} (${b.cause}) stays with you: ${
          failed.has(b.id)
            ? "the TL missed its deadline after your answer (a TL failure)"
            : "your answer did not clear it and the TL has had two deliveries"
        }`,
    );
}

/**
 * Rule: asks the running EM for a digest when the interval has passed since the latest one
 * (or since the EM started), and never in the owner's quiet hours. An unacked digest blocks a new one for 24 hours.
 * The digest is the block of `buildOwnerDigest`; when its lines equal those of the last digest sent, nothing is sent.
 * Returns the id of the stored message, or null.
 */
export function requestEmDigest(
  store: Store,
  config: Config,
  now: number,
  env: Readonly<Record<string, string | undefined>> = process.env,
): number | null {
  const em = store.runningSessions().find((s) => s.role === "em");
  if (em === undefined || inQuietHours(config, now)) return null;
  const last = store
    .messagesOf(["em"])
    .findLast(
      (m) => m.from_addr === "tick" && m.to_addr === "em" && m.text.startsWith(DIGEST_PREFIX),
    );
  if (last !== undefined && last.acked_at === null && now - last.created_at < LOST_AFTER_MS)
    return null;
  const base = last?.created_at ?? em.started_at;
  if (now - base < emDigestIntervalSeconds(config) * 1000) return null;
  const digest = buildOwnerDigest(store, config, env, now, { write: true });
  if (!digest.changed) return null;
  return store.atomically(() => {
    const message = store.addDevdMessage({
      kind: "digest-due",
      type: "message",
      from: "tick",
      to: "em",
      text: `${DIGEST_TEXT}\n${digest.text}${emBlockerText(store)}`,
    });
    digest.markNamed();
    if (digest.usage.warn_due)
      store.appendEvent("usage.warned", { week_start: digest.usage.week_start });
    store.appendEvent("digest.sent", {
      lines: digest.lines,
      message,
    });
    return message;
  });
}
