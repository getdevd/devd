import type { Config } from "./config.ts";
import { trackerIdOf } from "./ids.ts";
import { type OwnerNeed, unmetOwnerNeeds } from "./owner-need.ts";
import type { GapRow, Store } from "./store.ts";

/** The kinds of cause a request or a "cannot judge" criterion names. */
export const GAP_KINDS: readonly string[] = [
  "credential",
  "human-action",
  "test-environment",
  "deploy",
  "spend",
  "decision",
];

/** A resource name: lower case words joined by hyphens. */
export const RESOURCE_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** The longest resource name. It leaves room in a 600-character report for every field. */
export const MAX_RESOURCE_CHARS = 60;

/** The cause of a blocker. */
export type Cause = { readonly kind: string; readonly resource: string };

/** The kinds where one act clears the cause for every card. */
const ONE_ACT_KINDS: ReadonlySet<string> = new Set(["credential", "test-environment"]);

/** Why a cause is refused, or null when it is valid and listed for the project. */
export function causeRefusal(store: Store, project: string, cause: Cause): string | null {
  if (!GAP_KINDS.includes(cause.kind))
    return `kind "${cause.kind}" is not one of ${GAP_KINDS.join(", ")}`;
  if (!RESOURCE_NAME.test(cause.resource))
    return `resource "${cause.resource}" must be lower case words joined by hyphens`;
  if (cause.resource.length > MAX_RESOURCE_CHARS)
    return `resource "${cause.resource.slice(0, 20)}..." is longer than ${MAX_RESOURCE_CHARS} characters`;
  const names = store.gapResources(project, cause.kind);
  if (names.includes(cause.resource)) return null;
  return `resource "${cause.resource}" is not listed for ${cause.kind}; listed: ${
    names.length === 0 ? "none" : names.join(", ")
  }; add one with \`devd gap resource add ${cause.kind} <name>\``;
}

/**
 * The resource names that mean another name, by `project`, kind and name: from the merge events
 * of `devd gap resource merge`, newest state, an unmerge removing its entry. Records keep the
 * name they were filed with; every comparison of causes goes through `canonicalResource`.
 */
export type Merges = ReadonlyMap<string, string>;

const mergeKey = (project: string, kind: string, name: string): string =>
  gapKey(project, kind, name);

/** The event kinds of a merge and an unmerge. */
export const MERGED = "gap.resource-merged";
export const UNMERGED = "gap.resource-unmerged";

/** The merges in force, folded from the events in order. */
export function gapMerges(store: Pick<Store, "eventsOfKind">): Merges {
  const merges = new Map<string, string>();
  for (const e of store.eventsOfKind(MERGED, UNMERGED)) {
    const { project, kind, from, into } = e.data;
    if (typeof kind !== "string" || typeof from !== "string") continue;
    const key = mergeKey(typeof project === "string" ? project : "", kind, from);
    if (e.kind === MERGED && typeof into === "string") merges.set(key, into);
    else if (e.kind === UNMERGED) merges.delete(key);
  }
  return merges;
}

/** The name a resource counts under: the one it was merged into, else itself. */
export function canonicalResource(
  merges: Merges,
  project: string,
  kind: string,
  resource: string,
): string {
  return merges.get(mergeKey(project, kind, resource)) ?? resource;
}

/** The gap states in which a name has live work; a merge of such a name is refused. */
const LIVE_STATES: ReadonlySet<string> = new Set([
  "open",
  "reported",
  "approved",
  "fix-landed",
  "reopened",
]);

/** Why `from` may not be merged into `into` for a kind and project, or null when it may. */
export function mergeRefusal(
  store: Store,
  project: string,
  kind: string,
  from: string,
  into: string,
): string | null {
  if (!GAP_KINDS.includes(kind)) return `kind "${kind}" is not one of ${GAP_KINDS.join(", ")}`;
  if (from === into) return `${from} cannot be merged into itself`;
  const names = store.gapResources(project, kind);
  for (const n of [from, into])
    if (!names.includes(n))
      return `resource "${n}" is not listed for ${kind}; listed: ${names.length === 0 ? "none" : names.join(", ")}`;
  const merges = gapMerges(store);
  const target = merges.get(mergeKey(project, kind, into));
  if (target !== undefined) return `${into} is merged into ${target}; merge into ${target}`;
  if (merges.has(mergeKey(project, kind, from)))
    return `${from} is already merged into ${merges.get(mergeKey(project, kind, from))}`;
  const prefix = mergeKey(project, kind, "");
  for (const [k, v] of merges)
    if (v === from && k.startsWith(prefix))
      return `${k.slice(prefix.length)} is merged into ${from}; unmerge it first`;
  const live = store
    .listGaps()
    .find(
      (g) =>
        g.project === project &&
        g.cause_kind === kind &&
        g.resource === from &&
        LIVE_STATES.has(g.state),
    );
  return live === undefined
    ? null
    : `${from} has gap ${live.id} in state ${live.state}; merge after it is answered or fixed`;
}

/** One card that a cause blocks now, with the time the block began. */
export type Blocked = { readonly card: string; readonly since: number };

/** The key of a gap: project, kind and resource. */
export const gapKey = (project: string, kind: string, resource: string): string =>
  `${project}\n${kind}\n${resource}`;

/** The project of a card: its Engineer's project, else its verifier's. */
export function projectOfCard(store: Store, card: string): string {
  const own = store.sessionsNamed(`eng:${card}`).findLast((r) => r.project !== null);
  const ver = store.sessionsNamed(`ver:${card}`).findLast((r) => r.project !== null);
  return own?.project ?? ver?.project ?? "";
}

/**
 * The project of a card for a new cause: the project of a session on the card, else the one
 * whose tracker connection holds the card, else null. An owner or EM call has no session project,
 * so the card decides.
 */
export function cardProject(
  store: Store,
  config: Pick<Config, "projects">,
  card: string,
): string | null {
  const found = projectOfCard(store, card);
  if (found !== "") return found;
  const names = new Set(
    store
      .trackerCardRowsById(trackerIdOf(card))
      .filter((r) => r.linear_id === trackerIdOf(card))
      .map((r) => r.connection),
  );
  const matches = Object.entries(config.projects ?? {}).filter(
    ([, p]) => p.connection !== undefined && names.has(p.connection),
  );
  return matches.length === 1 ? (matches[0]?.[0] ?? null) : null;
}

/** A cause stored in a verdict: the project is the verifier's, stored when it reported. */
export type StoredCause = Cause & {
  readonly project?: string;
  readonly evidence?: string;
  /** The criterion number of the entry. */
  readonly n?: number;
};

/** The causes of the "cannot judge" criteria in the JSON of a verdict. */
export function judgeCauses(criteria: string): StoredCause[] {
  try {
    const list: unknown = JSON.parse(criteria);
    if (!Array.isArray(list)) return [];
    return list.flatMap(
      (c: { verdict?: unknown; n?: unknown; evidence?: unknown; cause?: Partial<StoredCause> }) =>
        c.verdict === "CANNOT_JUDGE" &&
        typeof c.cause?.kind === "string" &&
        typeof c.cause.resource === "string"
          ? [
              {
                kind: c.cause.kind,
                resource: c.cause.resource,
                ...(typeof c.cause.project === "string" ? { project: c.cause.project } : {}),
                ...(typeof c.evidence === "string" ? { evidence: c.evidence } : {}),
                ...(typeof c.n === "number" ? { n: c.n } : {}),
              },
            ]
          : [],
    );
  } catch {
    return [];
  }
}

/**
 * The current blockers grouped by gap key: each unmet request with a cause, and each card whose
 * newest verdict is "cannot judge" with a cause. A card counts once. Older records have no
 * cause and count nowhere.
 */
export function currentBlockers(store: Store): Map<string, Blocked[]> {
  const groups = new Map<string, Map<string, number>>();
  const merges = gapMerges(store);
  const add = (project: string, c: Cause, card: string, since: number): void => {
    const key = gapKey(project, c.kind, canonicalResource(merges, project, c.kind, c.resource));
    const cards = groups.get(key) ?? new Map<string, number>();
    cards.set(card, Math.min(cards.get(card) ?? since, since));
    groups.set(key, cards);
  };
  for (const n of unmetOwnerNeeds(store))
    if (n.kind !== null && n.resource !== null)
      add(n.project ?? "", { kind: n.kind, resource: n.resource }, n.card, n.at);
  for (const v of store.newestPmvVerdicts())
    if (v.verdict === "CANNOT_JUDGE")
      for (const c of judgeCauses(v.criteria))
        add(c.project ?? projectOfCard(store, v.card_id), c, v.card_id, v.at);
  return new Map(
    [...groups].map(([key, cards]) => [
      key,
      [...cards].map(([card, since]) => ({ card, since })).sort((a, b) => a.since - b.since),
    ]),
  );
}

/** True when a cause of a record is the gap's cause, both read after the merges. */
const sameCause = (
  merges: Merges,
  g: GapRow,
  project: string | null,
  kind: unknown,
  resource: unknown,
): boolean =>
  (project ?? "") === g.project &&
  kind === g.cause_kind &&
  typeof resource === "string" &&
  canonicalResource(merges, g.project, g.cause_kind, resource) ===
    canonicalResource(merges, g.project, g.cause_kind, g.resource);

/** True when a reported gap of one-act kind keeps the need from the owner. */
export function suppressedNeed(store: Store, need: OwnerNeed): boolean {
  if (need.kind === null || need.resource === null || !ONE_ACT_KINDS.has(need.kind)) return false;
  const merges = gapMerges(store);
  return store
    .listGaps()
    .some(
      (g) =>
        sameCause(merges, g, need.project, need.kind, need.resource) &&
        (g.state === "reported" || g.state === "approved" || g.state === "fix-landed"),
    );
}

/** The times at which the cause of a gap was recorded, met or passed. */
export type CauseEvents = {
  readonly added: { card: string; at: number }[];
  readonly met: { card: string; at: number }[];
  readonly passed: { card: string; at: number }[];
};

/** The events that show the cause of a gap was recorded or cleared. */
export function causeEvents(
  store: Store,
  gap: GapRow,
  cards: readonly string[] = gap.cards,
): CauseEvents {
  const events = store.eventsOfKind("owner_need.added", "owner_need.met");
  const merges = gapMerges(store);
  const own = new Map<number, string>();
  const added: CauseEvents["added"] = [];
  for (const e of events)
    if (
      e.kind === "owner_need.added" &&
      typeof e.data.card === "string" &&
      sameCause(
        merges,
        gap,
        typeof e.data.project === "string" ? e.data.project : null,
        e.data.kind,
        e.data.resource,
      )
    ) {
      own.set(e.id, e.data.card);
      added.push({ card: e.data.card, at: e.at });
    }
  const met = events.flatMap((e) => {
    const card = typeof e.data.need === "number" ? own.get(e.data.need) : undefined;
    return e.kind === "owner_need.met" && card !== undefined && cards.includes(card)
      ? [{ card, at: e.at }]
      : [];
  });
  const passed: CauseEvents["passed"] = [];
  // Every stored verdict counts: a later commit's verdict does not erase an earlier one.
  for (const v of store.allPmvVerdicts()) {
    if (v.verdict === "PASS" && cards.includes(v.card_id))
      passed.push({ card: v.card_id, at: v.at });
    else if (
      judgeCauses(v.criteria).some((c) =>
        sameCause(merges, gap, c.project ?? projectOfCard(store, v.card_id), c.kind, c.resource),
      )
    )
      added.push({ card: v.card_id, at: v.at });
  }
  return { added, met, passed };
}

/**
 * When the card reached the Done state that the gap project's tracker connection names;
 * undefined while it is in any other state, Canceled included. The time is the newest recorded
 * move to Done. A card with no such record has the time it was last seen open, else the time of the cache row.
 */
export function finishedAt(
  store: Store,
  config: Pick<Config, "connections" | "projects">,
  project: string,
  card: string,
): number | undefined {
  const connection = config.projects?.[project]?.connection;
  const rows = store
    .trackerCardRowsById(card)
    .filter(
      (r) => r.linear_id === card && (connection === undefined || r.connection === connection),
    );
  if (rows.length === 0 || store.cardStage(card) !== "done") return undefined;
  const moved = store
    .cardEvents(card)
    .filter(
      (e) =>
        e.kind === "card.moved" &&
        e.data.state === "done" &&
        rows.some((r) => r.connection === e.data.connection),
    )
    .at(-1);
  if (moved !== undefined) return moved.at;
  // KNOWN LIMIT (accepted by the owner's TL): the tracker keeps no completion time for a card
  // that was not moved by devd. The bound is the last gap step that saw the card open, so it is
  // up to one hour before the real completion; a result in that hour counts as after the fix.
  const open = store
    .eventsOfKind("gap.fix-open")
    .filter((e) => e.data.card === card)
    .at(-1);
  return open?.at ?? Math.min(...rows.map((r) => r.refreshed_at));
}

/** The fixed recommendation line of a kind. */
export function recommendation(kind: string, resource: string): string {
  if (kind === "credential")
    return "Recommendation: store the secret where the agents can read it.";
  if (kind === "human-action") return "Recommendation: automate the step as a smoke or real test.";
  if (kind === "test-environment") return "Recommendation: build the missing test rig.";
  return `Recommendation: none, this names the ${kind} gap ${resource} only.`;
}

/** The cause kind of a finding of the retro. It is no kind of request or verdict. */
export const PATTERN_KIND = "pattern";

/** The longest proposed fix and the longest cause of a finding. */
export const MAX_FINDING_TEXT = 300;

/** The size a finding must reach in one unit of the cost of its shapes over 7 days. */
const FINDING_MIN: Readonly<Record<string, number>> = {
  idle_slot_hours: 4,
  gate_hours: 5,
  session_minutes: 120,
  tokens: 5_000_000,
  messages: 20,
};
/** The rows that a pattern with no cost in any unit needs. */
const FINDING_MIN_ROWS = 50;

/** The count and the costs of one pattern shape. */
export type ShapeCost = {
  readonly count: number;
  readonly costs: Readonly<Record<string, number | null | undefined>>;
};

/** The cost of shapes added per unit, not rounded; `rows` is the sum of their counts. */
function sumCost(shapes: readonly ShapeCost[]): Record<string, number> {
  const total: Record<string, number> = {};
  for (const s of shapes) {
    total.rows = (total.rows ?? 0) + s.count;
    for (const [unit, cost] of Object.entries(s.costs))
      if (typeof cost === "number") total[unit] = (total[unit] ?? 0) + cost;
  }
  return total;
}

/** The cost of shapes added per unit and rounded to two decimals, for storing and showing. */
export function findingCost(shapes: readonly ShapeCost[]): Record<string, number> {
  return Object.fromEntries(
    Object.entries(sumCost(shapes)).map(([u, n]) => [u, Math.round(n * 100) / 100]),
  );
}

/** Why shapes are too small for a finding, with the numbers, or null when one number is large. */
export function findingSizeRefusal(shapes: readonly ShapeCost[]): string | null {
  const raw = sumCost(shapes);
  if (Object.entries(FINDING_MIN).some(([unit, min]) => (raw[unit] ?? 0) >= min)) return null;
  const cost = findingCost(shapes);
  const countOnly = shapes
    .filter((s) => !Object.values(s.costs).some((c) => typeof c === "number"))
    .reduce((n, s) => n + s.count, 0);
  if (countOnly >= FINDING_MIN_ROWS) return null;
  const have = Object.entries(cost)
    .filter(([unit]) => unit !== "rows")
    .map(([unit, n]) => `${n} ${unit.replaceAll("_", " ")}`);
  return `below the size of a finding: ${have.length === 0 ? `${countOnly} rows` : have.join(", ")}; a finding needs 4 idle slot-hours, 5 gate hours, 120 session minutes, 5 million tokens, 20 messages, or ${FINDING_MIN_ROWS} rows for shapes that have only a count`;
}

/** A cost per unit as text: `6.0 idle slot-hours, 170 rows`. */
export function costText(cost: Readonly<Record<string, number>>): string {
  const names: Record<string, string> = {
    idle_slot_hours: "idle slot-hours",
    gate_hours: "gate hours",
    session_minutes: "session minutes",
    tokens: "tokens",
    messages: "messages",
    rows: "rows",
  };
  const parts = Object.entries(cost)
    .filter(([, n]) => n > 0)
    .map(([unit, n]) => {
      const fraction = unit === "idle_slot_hours" || unit === "gate_hours" || !Number.isInteger(n);
      return `${fraction ? n.toFixed(1) : String(n)} ${names[unit] ?? unit}`;
    });
  return parts.length === 0 ? "none" : parts.join(", ");
}

/** The answer line of a report of a gap or finding. */
export const answerLine = (word: "gap" | "finding", id: number): string =>
  `Answer "${word} ${id} yes" or "${word} ${id} no <reason>".`;

/** Stores the answer, the new state and, on approve, the one message to the EM. Returns the change id. */
export function recordAnswer(
  store: Store,
  gap: GapRow,
  verb: "approve" | "decline",
  by: string,
  reason: string,
  prompt: number | null,
): number {
  const change = store.addGapChange(gap.id, "answer", by, {
    answer: verb,
    reason,
    cards: gap.cards,
    ...(prompt === null ? {} : { owner_prompt: prompt }),
  });
  store.saveGap({ ...gap, state: verb === "approve" ? "approved" : "declined" });
  if (verb === "approve") {
    const what =
      gap.finding === null
        ? `The owner approved gap ${gap.id}: ${gap.cause_kind} ${gap.resource} blocks ${gap.cards.join(", ")}. ${recommendation(gap.cause_kind, gap.resource)}`
        : `The owner approved finding ${gap.id}: ${gap.finding.cause} Proposed fix: ${gap.finding.fix}`;
    store.addDevdMessage({
      kind: "gap-approved",
      type: "message",
      from: "tick",
      to: "em",
      text: `${what} Create one card for the fix, then run \`devd gap fix ${gap.id} <card>\`.`,
    });
  }
  return change;
}

/** The event kinds of a row added to the resource list and a row removed from it. */
export const ADDED = "gap.resource-added";
const REMOVED = "gap.resource-removed";

type Target = { project: string; kind: string; name: string };

const gapUsers = (store: Store, t: Target): string[] =>
  store
    .listGaps()
    .filter(
      (g) =>
        g.project === t.project &&
        g.cause_kind === t.kind &&
        g.resource === t.name &&
        LIVE_STATES.has(g.state),
    )
    .map((g) => `gap ${g.id} (${g.state})`);

const needUsers = (store: Store, t: Target): string[] =>
  unmetOwnerNeeds(store)
    .filter((n) => (n.project ?? "") === t.project && n.kind === t.kind && n.resource === t.name)
    .map((n) => `owner need ${n.id} of card ${n.card}`);

const causeUsers = (store: Store, t: Target): string[] =>
  store
    .newestPmvVerdicts()
    .filter((v) => v.verdict === "CANNOT_JUDGE")
    .filter((v) =>
      judgeCauses(v.criteria).some(
        (c) =>
          (c.project ?? projectOfCard(store, v.card_id)) === t.project &&
          c.kind === t.kind &&
          c.resource === t.name,
      ),
    )
    .map((v) => `stored cause of card ${v.card_id}`);

function mergeUsers(store: Store, t: Target): string[] {
  const prefix = mergeKey(t.project, t.kind, "");
  const users: string[] = [];
  for (const [k, into] of gapMerges(store)) {
    if (!k.startsWith(prefix)) continue;
    const from = k.slice(prefix.length);
    if (from === t.name) users.push(`merge into ${into}; unmerge it first`);
    else if (into === t.name) users.push(`merge of ${from} into it; unmerge it first`);
  }
  return users;
}

/**
 * What still names a listed resource: each open gap, unmet owner need and stored "cannot judge"
 * cause of the project and kind, and each merge that has the name as its source or target.
 * Empty: nothing names it.
 */
export function resourceUsers(store: Store, t: Target): string[] {
  return [
    ...gapUsers(store, t),
    ...needUsers(store, t),
    ...causeUsers(store, t),
    ...mergeUsers(store, t),
  ];
}

/** The session that added a listed row, from its newest add event; undefined for a legacy row. */
function resourceAdder(
  store: Pick<Store, "eventsOfKind">,
  project: string,
  kind: string,
  name: string,
): string | undefined {
  const e = store
    .eventsOfKind(ADDED)
    .findLast((x) => x.data.project === project && x.data.kind === kind && x.data.name === name);
  return typeof e?.data.session === "string" ? e.data.session : undefined;
}

/**
 * Why a row may not be removed, or null when it may. `own` is the session that asks when it
 * may remove only a row it added (or a legacy row); null: any row may go.
 */
export function removeRefusal(store: Store, t: Target, own: string | null): string | null {
  if (!store.gapResources(t.project, t.kind).includes(t.name))
    return `${t.name} is not listed for ${t.kind}`;
  const adder = own === null ? undefined : resourceAdder(store, t.project, t.kind, t.name);
  if (adder !== undefined && adder !== own)
    return `${t.name} was added by ${adder}; only that session, a TL, the EM or the owner may remove it`;
  const users = resourceUsers(store, t);
  return users.length > 0 ? `${t.name} is still named by ${users.join("; ")}` : null;
}

/** Deletes a listed row and records `gap.resource-removed`. False when the row is not listed. */
export function removeResource(store: Store, at: Target, session: string, reason: string): boolean {
  if (!store.removeGapResource(at.project, at.kind, at.name)) return false;
  store.appendEvent(REMOVED, { ...at, session, reason });
  return true;
}
