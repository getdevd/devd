import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectTeams } from "../core/card-namespaces.ts";
import { type Config, emTimezone } from "../core/config.ts";
import { suppressedNeed } from "../core/gap.ts";
import { trackerIdOf } from "../core/ids.ts";
import { GUIDANCE_VERSION } from "../core/owner-guidance.ts";
import {
  closeNeedsOfFinishedCards,
  finishedOwnerRequests,
  needsOfFinishedCards,
  ownerListNeeds,
  unmetOwnerNeeds,
} from "../core/owner-need.ts";
import { ScopeItemJson } from "../core/scope.ts";
import {
  OWNER_RECENT_MS,
  type SessionRow,
  type Store,
  type TrackerCardRow,
} from "../core/store.ts";
import { incidentNoticeIds } from "./cos-incidents.ts";
import { usageFacts } from "./em-digest.ts";
import { activeParks } from "./park.ts";

const DAY_MS = 24 * 3_600_000;
/** An Engineer that stopped longer ago than this is not stuck: it is old news. */
const STUCK_DAYS = 7;
/** A landing older than this and still with no verdict is not listed as being built. */
const NEXT_MAX = 3;
const KEEP_PAGES = 30;
const BAR_DAYS = 7;
const WEEK_BARS = 8;
const SLOW_MAX = 3;
const TEXT_CHARS = 200;
const REASON_CHARS = 120;

type PageCard = { readonly card: string; readonly title: string };
type StuckCard = PageCard & { readonly reason: string; readonly who: string };
type PageProject = {
  readonly name: string;
  readonly shipped: PageCard[];
  readonly building: PageCard[];
  readonly stuck: StuckCard[];
  readonly next: PageCard[];
};
type Waiting = {
  readonly kind: "need" | "request";
  readonly id: number;
  /** The question: the stored text without its `Option:` lines, joined and cut. */
  readonly text: string;
  /** The first line of the question, for the line of the answer text. */
  readonly head: string;
  /** The answer options, the first recommended. */
  readonly options: readonly string[];
  readonly since: number;
};

/** Everything the page shows, read from the store once. */
export type PageData = {
  readonly now: number;
  readonly zone: string;
  /** The local day of `now`, `YYYY-MM-DD`. */
  readonly day: string;
  readonly waiting: Waiting[];
  /** Open requests older than 7 days: counted, not listed. */
  readonly olderRequests: number;
  /** Landings older than 7 days with no result or a FAIL, and no live Engineer: counted, not listed. */
  readonly olderLandings: number;
  /** The last 7 local days, oldest first, with the cards shipped on each. */
  readonly bars: { readonly day: string; readonly shipped: number }[];
  readonly projects: PageProject[];
  /** The share of the weekly token limit in percent, only when the warning is due. */
  readonly weekShare: number | null;
  /** True when the warning is due and not yet recorded for this week. */
  readonly warnDue: boolean;
  readonly weekStart: number;
  /** The lines of the owner guidance added and removed since the last digest. */
  readonly guidance: { readonly added: string[]; readonly removed: string[] };
  /** One short line for each answer the `em` session gave to an ask since then, in its own name. */
  readonly answers: string[];
  /** `weekly` on a Monday and with `--week`: the bars are weeks, and `news` and `slow` are set. */
  readonly form: "daily" | "weekly";
  /** Weekly form: the cards shipped since the last digest. */
  readonly news: PageCard[];
  /** Weekly form: the cards of the week with the longest time from first Engineer start to landing. */
  readonly slow: (PageCard & { readonly ms: number })[];
};

const linesOf = (text: string): string[] =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");

/** The guidance lines that differ between the version at `since` and the newest version. */
function guidanceChange(store: Store, since: number): PageData["guidance"] {
  const versions = store.eventsOfKind(GUIDANCE_VERSION);
  const text = (e: { readonly data: Record<string, unknown> } | undefined): string[] =>
    typeof e?.data.text === "string" ? linesOf(e.data.text) : [];
  const before = text(versions.filter((e) => e.at < since).at(-1));
  const now = text(versions.at(-1));
  return {
    added: now.filter((l) => !before.includes(l)),
    removed: before.filter((l) => !now.includes(l)),
  };
}

/** The answers of the `em` session itself: one that relays an owner prompt is the owner's own. */
function emAnswers(store: Store, since: number): string[] {
  const own = new Set(["em", ...store.sessionsNamed("em").map((x) => x.session_id)]);
  return store
    .messagesSince(since)
    .filter(
      (m) =>
        m.message_kind === "session-answer" &&
        own.has(m.from_addr) &&
        (m.owner_prompt_id ?? null) === null,
    )
    .map((m) => `to ${m.to_addr}: ${cut(m.text, 120)}`);
}

const cut = (text: string, n: number): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat;
};

/** The local calendar day of `at` in `zone`, as `YYYY-MM-DD`. */
export function localDay(at: number, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(at));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** The minute of the local day at `at` in `zone`. */
export function localMinute(at: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  }).formatToParts(new Date(at));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return get("hour") * 60 + get("minute");
}

/** The `n` local days that end with `day`, oldest first. */
function lastDays(day: string, n: number): string[] {
  const [y = 0, m = 1, d = 1] = day.split("-").map(Number);
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i--)
    out.push(new Date(Date.UTC(y, m - 1, d - i)).toISOString().slice(0, 10));
  return out;
}

/** The local day `n` days after `day`, `YYYY-MM-DD`; `n` may be negative. */
function addDays(day: string, n: number): string {
  const [y = 0, m = 1, d = 1] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** The weekday of a local day: 0 is Sunday, 1 is Monday. */
const weekdayOf = (day: string): number => new Date(`${day}T00:00:00Z`).getUTCDay();

/** True when the local day is a Monday: the page of that day has the weekly form. */
export const isWeeklyDay = (day: string): boolean => weekdayOf(day) === 1;

/**
 * The last `n` weeks of 7 local days, oldest first. The newest week ends on the latest Sunday
 * before `day`.
 */
function lastWeeks(day: string, n: number): string[][] {
  const sunday = addDays(day, -(weekdayOf(day) === 0 ? 7 : weekdayOf(day)));
  const days = lastDays(sunday, n * 7);
  return Array.from({ length: n }, (_, i) => days.slice(i * 7, i * 7 + 7));
}

/** One landing of a card with the verdict of that landing, when there is one. */
type Landing = { readonly card: string; readonly at: number; verdict: string | null };

/** The landings since `since`, from the events; each takes the newest verdict that follows it. */
function landingsSince(store: Store, since: number): Landing[] {
  const open = new Map<string, Landing>();
  const out: Landing[] = [];
  for (const e of store.eventsOfKind({ since }, "card.landed", "pmv.verdict")) {
    const card = e.data.card;
    if (typeof card !== "string") continue;
    if (e.kind === "card.landed") {
      const landing: Landing = { card, at: e.at, verdict: null };
      out.push(landing);
      open.set(card, landing);
    } else {
      const landing = open.get(card);
      if (landing !== undefined)
        landing.verdict = typeof e.data.verdict === "string" ? e.data.verdict : null;
    }
  }
  return out;
}

const closed = (store: Store, card: string): boolean => {
  const stage = store.cardStage(card);
  return stage === "done" || stage === "canceled";
};

const isLive = (s: SessionRow): boolean =>
  (s.status === "running" || s.status === "waiting-in-hook") && !s.wait_reason;

/**
 * The project of a card: the one whose teams hold the id prefix, the one on the connection that
 * the tracker cache shows for the card first; else the project of its Engineer; else `other`.
 */
function projectOf(
  store: Store,
  config: Config,
  rows: readonly TrackerCardRow[],
  card: string,
): string {
  const id = trackerIdOf(card);
  const prefix = id.slice(0, id.lastIndexOf("-"));
  const own = rows.filter((r) => r.linear_id === id);
  const holding = Object.entries(config.projects ?? {}).filter(([name]) =>
    projectTeams(config, name).includes(prefix),
  );
  // A project whose `owns` scope allows the last read of the card on its connection wins; a project
  // with no `owns` takes the card by connection and team; the first team match is the last resort.
  const reads = (p: (typeof holding)[number][1]) =>
    own.filter((r) => r.connection === p.connection);
  const scoped = holding.find(([, p]) =>
    reads(p).some((r) => {
      const item = r.item == null ? null : ScopeItemJson.safeParse(JSON.parse(r.item));
      return p.owns !== undefined && item?.success === true && store.ownsAllows(p.owns, item.data);
    }),
  );
  const named =
    scoped ??
    holding.find(([, p]) => p.owns === undefined && reads(p).length > 0) ??
    holding.find(([, p]) => reads(p).length > 0) ??
    holding[0];
  return named?.[0] ?? store.newestEngineerSession(card)?.project ?? "other";
}

const OPTION_LINE = /^\s*Option:\s*(.*?)\s*$/;

/** Splits stored text into its question and the `Option:` lines, read before the text is joined and cut. */
function splitOptions(stored: string): { text: string; head: string; options: string[] } {
  const options: string[] = [];
  const rest: string[] = [];
  for (const line of stored.split("\n")) {
    const m = OPTION_LINE.exec(line);
    if (m === null) rest.push(line);
    else if ((m[1] ?? "") !== "") options.push(m[1] ?? "");
  }
  const head = rest.find((l) => l.trim() !== "") ?? "";
  return { text: cut(rest.join("\n"), TEXT_CHARS), head: cut(head, TEXT_CHARS), options };
}

/**
 * What waits for the owner: the open needs at any age and the unanswered requests of the last 7
 * days, oldest first, and the number of older requests, by the rule of `devd owner`.
 */
function waitingOf(
  store: Store,
  config: Config,
  now: number,
): { waiting: Waiting[]; older: number } {
  const finished = new Set(needsOfFinishedCards(store, config).map((n) => n.id));
  const needs: Waiting[] = ownerListNeeds(store)
    .filter((n) => !suppressedNeed(store, n) && !finished.has(n.id))
    .map((n) => ({ kind: "need", id: n.id, ...splitOptions(n.what), since: n.at }));
  const done = new Set(finishedOwnerRequests(store, config).map((m) => m.id));
  const notices = incidentNoticeIds(store);
  const cutoff = now - OWNER_RECENT_MS;
  const open = store.openOwnerMessages(0).filter((m) => !done.has(m.id) && !notices.has(m.id));
  const requests: Waiting[] = open
    .filter((m) => m.created_at >= cutoff)
    .map((m) => ({ kind: "request", id: m.id, ...splitOptions(m.text), since: m.created_at }));
  return {
    waiting: [...needs, ...requests].sort((a, b) => a.since - b.since),
    older: open.length - requests.length,
  };
}

type Block = { -readonly [K in keyof PageProject]: PageProject[K] };

/** What the sections read: the store, the config, the cards of the tracker cache and the blocks. */
type Ctx = {
  readonly store: Store;
  readonly config: Config;
  readonly now: number;
  readonly item: (card: string) => PageCard;
  readonly project: (card: string) => Block;
  /** Cards already placed in a block: a card is in one list only. */
  readonly placed: Set<string>;
  readonly byCard: ReadonlyMap<string, SessionRow[]>;
};

/** The Engineer sessions by card, newest last. */
function engineersByCard(store: Store): Map<string, SessionRow[]> {
  const byCard = new Map<string, SessionRow[]>();
  for (const s of store.listSessions()) {
    if (s.role !== "engineer" || s.verifier === true || s.card_id === null) continue;
    byCard.set(s.card_id, [...(byCard.get(s.card_id) ?? []), s]);
  }
  return byCard;
}

/** Shipped: landed since the last digest, and the verdict of that landing is PASS. */
function shippedOf(c: Ctx, newest: ReadonlyMap<string, Landing>, since: number): void {
  for (const l of newest.values()) {
    if (l.at <= since || l.verdict !== "PASS") continue;
    c.project(l.card).shipped.push(c.item(l.card));
    c.placed.add(l.card);
  }
}

/**
 * Being built: a live Engineer at any age, or a landing of the last 7 days that still waits for a
 * verdict or has a FAIL. Returns the number of older landings of the second kind.
 */
function buildingOf(c: Ctx, newest: ReadonlyMap<string, Landing>): number {
  for (const [card, sessions] of c.byCard) {
    if (c.placed.has(card) || closed(c.store, card) || !sessions.some(isLive)) continue;
    c.project(card).building.push(c.item(card));
    c.placed.add(card);
  }
  let older = 0;
  for (const l of newest.values()) {
    if (c.placed.has(l.card) || closed(c.store, l.card)) continue;
    if (l.verdict !== null && l.verdict !== "FAIL") continue;
    if (c.now - l.at > STUCK_DAYS * DAY_MS) {
      older += 1;
      continue;
    }
    c.project(l.card).building.push(c.item(l.card));
    c.placed.add(l.card);
  }
  return older;
}

/** The reason an Engineer is not working, as stored. */
function whyStopped(s: SessionRow): string {
  if (s.wait_reason) return s.wait_reason;
  if (s.stop_reason) return s.stop_reason;
  return s.status === "unreachable" ? "unreachable" : `exited: ${s.exit_reason ?? "none"}`;
}

/** Stuck: no live Engineer, the newest stopped in the last 7 days without finishing. */
function stuckOf(c: Ctx): void {
  const held = new Set(unmetOwnerNeeds(c.store).map((n) => n.card));
  const stopped = c.store.latestExitTimes(
    [...c.byCard.values()].map((s) => s.at(-1)?.session_id ?? ""),
  );
  for (const [card, sessions] of c.byCard) {
    const last = sessions.at(-1);
    if (last === undefined || c.placed.has(card) || closed(c.store, card)) continue;
    if (last.exit_reason === "done") continue;
    const at = stopped.get(last.session_id) ?? last.last_activity_at ?? last.started_at;
    if (c.now - at > STUCK_DAYS * DAY_MS) continue;
    const reason = whyStopped(last);
    const p = c.project(card);
    const owner = held.has(card) || reason.startsWith("waiting on owner");
    p.stuck.push({
      ...c.item(card),
      reason: cut(reason, REASON_CHARS),
      who: owner ? "owner" : `tl:${p.name}`,
    });
    c.placed.add(card);
  }
}

/** Next: up to 3 Todo cards for each project that passed the text review and that devd may start. */
function nextOf(c: Ctx): void {
  const parks = activeParks(c.store);
  for (const r of c.store.readyTrackerCards()) {
    const card = r.linear_id;
    if (c.placed.has(card) || parks.has(card) || !c.store.specPassed(card)) continue;
    if (closed(c.store, card) || (c.byCard.get(card) ?? []).some(isLive)) continue;
    const p = c.project(card);
    if (p.next.length < NEXT_MAX && !p.next.some((n) => n.card === card)) p.next.push(c.item(card));
  }
}

/** The last 7 local days with the cards shipped on each: a card once a day, when its landing has a PASS. */
function barsOf(landings: readonly Landing[], days: readonly string[], zone: string) {
  const perDay = new Map<string, Set<string>>(days.map((d) => [d, new Set<string>()]));
  for (const l of landings) if (l.verdict === "PASS") perDay.get(localDay(l.at, zone))?.add(l.card);
  return days.map((d) => ({ day: d, shipped: perDay.get(d)?.size ?? 0 }));
}

/** The weeks with the cards shipped in each: a card once a week, when its landing has a PASS. */
function weekBarsOf(landings: readonly Landing[], weeks: readonly string[][], zone: string) {
  const weekOf = new Map<string, number>();
  weeks.forEach((w, i) => {
    for (const d of w) weekOf.set(d, i);
  });
  const per = weeks.map(() => new Set<string>());
  for (const l of landings) {
    const i = weekOf.get(localDay(l.at, zone));
    if (l.verdict === "PASS" && i !== undefined) per[i]?.add(l.card);
  }
  return weeks.map((w, i) => ({ day: w.at(-1) ?? "", shipped: per[i]?.size ?? 0 }));
}

/**
 * Weekly form: the cards of the newest week with a PASS landing go in the project blocks as
 * shipped. Returns the slow spots: the longest times from the first Engineer start to the landing.
 */
function weekShippedOf(
  c: Ctx,
  landings: readonly Landing[],
  week: readonly string[],
  zone: string,
): PageData["slow"] {
  const days = new Set(week);
  const landed = new Map<string, number>();
  for (const l of landings)
    if (l.verdict === "PASS" && days.has(localDay(l.at, zone)))
      landed.set(l.card, Math.max(landed.get(l.card) ?? 0, l.at));
  const slow: PageData["slow"] = [];
  for (const [card, at] of landed) {
    c.project(card).shipped.push(c.item(card));
    c.placed.add(card);
    const start = Math.min(...(c.byCard.get(card) ?? []).map((s) => s.started_at));
    if (Number.isFinite(start) && at > start) slow.push({ ...c.item(card), ms: at - start });
  }
  return slow.sort((a, b) => b.ms - a.ms || (a.card < b.card ? -1 : 1)).slice(0, SLOW_MAX);
}

/**
 * The start of the window of the page of today: the newest digest stored on an earlier local day,
 * else 24 hours back. A page made again later in the day shows the same shipped cards.
 */
export function pageSince(store: Store, config: Config, now: number): number {
  const zone = emTimezone(config);
  const today = localDay(now, zone);
  const earlier = store
    .eventsOfKind("owner.push-class")
    .filter((e) => e.data.push_kind === "digest" && localDay(e.at, zone) < today)
    .at(-1);
  return earlier?.at ?? now - DAY_MS;
}

/** Reads the store once into the data of the page. `since` is the time of the last digest. */
export function collectPage(
  store: Store,
  config: Config,
  env: Readonly<Record<string, string | undefined>>,
  now: number,
  since: number,
  forceWeek = false,
): PageData {
  const zone = emTimezone(config);
  const day = localDay(now, zone);
  const weekly = forceWeek || isWeeklyDay(day);
  const weeks = lastWeeks(day, WEEK_BARS);
  const days = lastDays(day, BAR_DAYS);
  const rows = store.listTrackerCards();
  const blocks = new Map<string, Block>();
  // Every landing is read: older ones with no verdict are counted by `buildingOf`.
  const landings = landingsSince(store, 0);
  const newest = new Map(landings.map((l) => [l.card, l]));
  const c: Ctx = {
    store,
    config,
    now,
    placed: new Set(),
    byCard: engineersByCard(store),
    item: (card) => {
      const id = trackerIdOf(card);
      const title =
        rows.find((r) => r.linear_id === id)?.title ?? store.latestCardText(card)?.title;
      return { card, title: cut(title ?? "", TEXT_CHARS) };
    },
    project: (card) => {
      const name = projectOf(store, config, rows, card);
      const own = blocks.get(name) ?? { name, shipped: [], building: [], stuck: [], next: [] };
      blocks.set(name, own);
      return own;
    },
  };
  const news: PageCard[] = [];
  let slow: PageData["slow"] = [];
  if (weekly) {
    slow = weekShippedOf(c, landings, weeks.at(-1) ?? [], zone);
    for (const l of newest.values()) {
      if (l.at <= since || l.verdict !== "PASS") continue;
      news.push(c.item(l.card));
      c.placed.add(l.card);
    }
  } else shippedOf(c, newest, since);
  const olderLandings = buildingOf(c, newest);
  stuckOf(c);
  nextOf(c);
  const usage = usageFacts(store, config, env, now);
  const { waiting, older } = waitingOf(store, config, now);
  return {
    now,
    zone,
    day,
    waiting,
    olderRequests: older,
    olderLandings,
    bars: weekly ? weekBarsOf(landings, weeks, zone) : barsOf(landings, days, zone),
    projects: [...blocks.values()]
      .filter((p) => p.shipped.length + p.building.length + p.stuck.length + p.next.length > 0)
      .sort((a, b) => (a.name < b.name ? -1 : 1)),
    weekShare: usage.warn_due ? usage.share_percent : null,
    warnDue: usage.warn_due,
    weekStart: usage.week_start,
    guidance: guidanceChange(store, since),
    answers: emAnswers(store, since),
    form: weekly ? "weekly" : "daily",
    news,
    slow,
  };
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** `3 h`, `2 d`: the time a thing has waited, in one unit. */
function waited(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  if (min < 60) return `${min} min`;
  if (min < 48 * 60) return `${Math.floor(min / 60)} h`;
  return `${Math.floor(min / 1440)} d`;
}

const STYLE = `body{font:16px/1.4 system-ui,sans-serif;margin:0;padding:12px;background:#fafafa;color:#111}
h1{font-size:20px;margin:0 0 8px}h2{font-size:17px;margin:20px 0 6px}
section{background:#fff;border:1px solid #ddd;border-radius:8px;padding:10px;margin:10px 0}
.n{display:inline-block;margin-right:12px}.n b{font-size:18px}
.wait{color:#a00}.muted{color:#666;font-size:14px}
ul{margin:4px 0 8px;padding-left:20px}
.bars{display:flex;align-items:flex-end;gap:6px;height:90px}
.bar{flex:1;text-align:center;font-size:12px}
.bar i{display:block;background:#2a6;min-height:1px}`;

/** One item of the waiting list: the question, its radio buttons and a box for a detail. */
function waitingItem(w: Waiting, now: number, index: number): string {
  const e = escapeHtml;
  const radios = w.options
    .map(
      (o, i) =>
        `<label><input type="radio" name="o${index}" value="${e(o)}"> ${e(o)}${i === 0 ? " (recommended)" : ""}</label>`,
    )
    .join("<br>");
  return `<li data-kind="${w.kind}" data-id="${w.id}" data-head="${e(w.head)}"><b>${w.kind === "need" ? "Need" : "Request"}</b>: ${e(w.text)} <span class="wait">waited ${e(waited(now - w.since))}</span>${radios === "" ? "" : `<div>${radios}</div>`}<div><input type="text" class="detail" placeholder="detail" aria-label="detail"></div></li>`;
}

/** The script of the page: it builds the text of the answers and calls no other host. */
const SCRIPT = `document.getElementById("copy").addEventListener("click",function(){
var lines=["My answers"];
document.querySelectorAll("li[data-id]").forEach(function(li){
var r=li.querySelector("input[type=radio]:checked");
var d=li.querySelector(".detail").value.trim();
if(!r&&d==="")return;
var parts=[li.dataset.kind+" "+li.dataset.id+": "+li.dataset.head];
if(r)parts.push(r.value);
if(d!=="")parts.push(d);
lines.push(parts.join(" | "));});
var text=lines.join("\\n");
var box=document.getElementById("all");
box.hidden=false;box.value=text;
var pick=function(){box.focus();box.select();};
try{navigator.clipboard.writeText(text).then(function(){},pick);}catch(x){pick();}
});`;

const list = (cards: readonly string[]): string =>
  cards.length === 0 ? "" : `<ul>${cards.map((c) => `<li>${c}</li>`).join("")}</ul>`;

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

/** The line that counts the open requests older than 7 days; empty when there are none. */
function olderRequestsLine(n: number): string {
  if (n === 0) return "";
  return `<p class="muted">${n} older ${plural(n, "request is", "requests are")} hidden. Run <code>devd owner --all</code> to list ${plural(n, "it", "them")}.</p>`;
}

/** The line that counts the older landings with no result or a FAIL; empty when there are none. */
function olderLandingsLine(n: number): string {
  if (n === 0) return "";
  return `<p class="muted">${n} older ${plural(n, "landing has", "landings have")} no result or a FAIL and ${plural(n, "is", "are")} not listed.</p>`;
}

/** The page: one HTML file with its own styles and no address of another host. */
export function renderPage(d: PageData): string {
  const e = escapeHtml;
  const top = Math.max(1, ...d.bars.map((b) => b.shipped));
  const waiting =
    d.waiting.length === 0
      ? `<p class="muted">Nothing waits for you.</p>`
      : `<ul>${d.waiting.map((w, i) => waitingItem(w, d.now, i)).join("")}</ul>
<p><button id="copy" type="button">Copy all answers</button></p>
<textarea id="all" rows="8" readonly hidden style="width:100%"></textarea>
<script>${SCRIPT}</script>`;
  const bars = d.bars
    .map(
      (b) =>
        `<div class="bar"><span>${b.shipped}</span><i style="height:${Math.round((b.shipped / top) * 70)}px"></i>${e(b.day.slice(5))}</div>`,
    )
    .join("");
  const blocks = d.projects
    .map((p) => {
      const t = (c: PageCard) => (c.title === "" ? e(c.card) : `${e(c.title)} (${e(c.card)})`);
      const stuck = p.stuck.map((c) => `${t(c)}: ${e(c.reason)}; ${e(c.who)} must act`);
      return `<section><h2>${e(p.name)}</h2>
<div><span class="n"><b>${p.shipped.length}</b> shipped</span><span class="n"><b>${p.building.length}</b> being built</span><span class="n"><b>${p.stuck.length}</b> stuck</span><span class="n"><b>${p.next.length}</b> next</span></div>
${list(p.shipped.map((c) => `Shipped: ${t(c)}`))}${list(p.building.map((c) => `Building: ${t(c)}`))}${list(stuck.map((s) => `Stuck: ${s}`))}${list(p.next.map((c) => `Next: ${t(c)}`))}</section>`;
    })
    .join("\n");
  const t = (c: PageCard) => (c.title === "" ? e(c.card) : `${e(c.title)} (${e(c.card)})`);
  const weekly = d.form === "weekly";
  const news = weekly
    ? `<section><h2>Shipped since the last digest</h2>${d.news.length === 0 ? `<p class="muted">Nothing shipped.</p>` : list(d.news.map(t))}</section>`
    : "";
  const slow = weekly
    ? `<section><h2>Slow spots</h2>${d.slow.length === 0 ? `<p class="muted">No shipped card has a time.</p>` : list(d.slow.map((c) => `${t(c)}: ${e(waited(c.ms))}`))}</section>`
    : "";
  const share =
    d.weekShare === null
      ? ""
      : `<p class="wait">Weekly token share: ${Math.round(d.weekShare)} % of the limit.</p>`;
  const g = d.guidance;
  const changed = [
    ...g.added.map((l) => `Added: ${e(l)}`),
    ...g.removed.map((l) => `Removed: ${e(l)}`),
  ];
  const decided =
    changed.length + d.answers.length === 0
      ? ""
      : `<section><h2>Chief of staff</h2>${list(changed)}${list(d.answers.map((a) => `Answered ${e(a)}`))}</section>
`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${weekly ? "Weekly digest" : "Digest"} ${e(d.day)}</title><style>${STYLE}</style></head><body>
<h1>${weekly ? "Weekly digest" : "Digest"} ${e(d.day)}</h1>
<section><h2>Waiting for you</h2>${waiting}${olderRequestsLine(d.olderRequests)}</section>
${news}<section><h2>${weekly ? "Shipped, last 8 weeks (each bar is the week that ends on its date)" : "Shipped, last 7 days"}</h2><div class="bars">${bars}</div></section>
${blocks}
${olderLandingsLine(d.olderLandings)}${slow}${decided}${share}</body></html>
`;
}

/** The text of the message to the owner: at most 3 lines. */
export function pageMessage(d: PageData, path: string): string {
  const shipped = d.projects.reduce((n, p) => n + p.shipped.length, 0);
  return [
    `${shipped} shipped.`,
    `${d.waiting.length} ${d.waiting.length === 1 ? "decision waits" : "decisions wait"} for you.`,
    path,
  ].join("\n");
}

/** The path of the page of a local day, in the folder `digests` of the devd home. */
const pagePath = (home: string, day: string): string => join(home, "digests", `${day}.html`);

/** Writes `html` to `file`, readable by its user only. */
export function writePageFile(file: string, html: string): void {
  writeFileSync(file, html, { mode: 0o600 });
  chmodSync(file, 0o600);
}

/** Keeps the 30 newest pages of the folder; other files stay. */
function prunePages(dir: string): void {
  const pages = readdirSync(dir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.html$/.test(f))
    .sort();
  for (const old of pages.slice(0, Math.max(0, pages.length - KEEP_PAGES)))
    rmSync(join(dir, old), { force: true });
}

/** Stores the page of the day in the digests folder and prunes the folder; returns its path. */
export function storePage(home: string, d: PageData): string {
  const dir = join(home, "digests");
  mkdirSync(dir, { recursive: true });
  const path = pagePath(home, d.day);
  writePageFile(path, renderPage(d));
  prunePages(dir);
  return path;
}

/** Closes the needs of finished cards before the page reads them, as the owner digest does. */
export function settleBeforePage(store: Store, config: Config): void {
  closeNeedsOfFinishedCards(store, config);
}
