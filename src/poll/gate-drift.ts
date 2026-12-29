import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import { type Config, type GateCheck, gateCheck } from "../core/config.ts";
import { trackerId } from "../core/ids.ts";
import { ok, type Result } from "../core/result.ts";
import type { EventRow, Store } from "../core/store.ts";
import { newestEngineerProject } from "../sessions/spawn.ts";
import {
  type CardError,
  cardProject,
  checkMilestoneExists,
  describeCardError,
  keyIn,
  newCardTarget,
  type OpenConnection,
  openConnection,
  resolveCurrentMilestone,
  teamAndParent,
} from "../trackers/cards.ts";
import {
  isClosedType,
  type PriorityLevel,
  type Tracker,
  type TrackerFactory,
} from "../trackers/tracker.ts";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

type Passing = { readonly at: number; readonly gate: number; readonly slowest: unknown };

/** The median; the mean of the two middle values for an even count. */
function median(values: readonly number[]): number {
  const v = [...values].sort((x, y) => x - y);
  const mid = v.length >> 1;
  const hi = v[mid] ?? 0;
  return v.length % 2 === 1 ? hi : ((v[mid - 1] ?? 0) + hi) / 2;
}

/**
 * The passing verifies of each project in the 7 days up to `now`, the span both windows of
 * `driftOf` lie in, by the project of the card's newest Engineer row.
 */
export function passingByProject(store: Store, now: number): Map<string, Passing[]> {
  const byProject = new Map<string, Passing[]>();
  const projectOf = new Map<string, string | null>();
  for (const e of store.eventsOfKind({ since: now - 7 * DAY_MS }, "verify.attempt")) {
    const gate = e.data.gate_s;
    const card = e.data.card;
    if (e.data.outcome !== "passed" || typeof gate !== "number" || typeof card !== "string")
      continue;
    if (!projectOf.has(card)) projectOf.set(card, newestEngineerProject(store, card));
    const project = projectOf.get(card);
    if (project === null || project === undefined) continue;
    const list = byProject.get(project) ?? [];
    list.push({ at: e.at, gate, slowest: e.data.slowest });
    byProject.set(project, list);
  }
  return byProject;
}

const s1 = (n: number) => n.toFixed(1);

function cardBody(
  project: string,
  target: number,
  now: readonly Passing[],
  baseline: readonly Passing[],
  minVerifies: number,
): string {
  const lines = [
    "## Goal",
    "",
    `Bring the median gate time of project ${project} to at most ${s1(target)} s.`,
    "",
    `Median now: ${s1(median(now.map((p) => p.gate)))} s over ${now.length} verifies.`,
    baseline.length >= minVerifies
      ? `Median 7 days ago: ${s1(median(baseline.map((p) => p.gate)))} s over ${baseline.length} verifies.`
      : "Median 7 days ago: no data.",
    "",
    "Slowest files in the newest passing verify:",
  ];
  const newest = now.reduce((a, b) => (b.at >= a.at ? b : a));
  if (Array.isArray(newest.slowest)) {
    for (const f of newest.slowest) {
      if (typeof f !== "object" || f === null || Array.isArray(f)) continue;
      if (typeof f.file === "string" && typeof f.seconds === "number")
        lines.push(`* ${f.file}: ${s1(f.seconds)} s`);
    }
  }
  return lines.join("\n");
}

export type GateDriftDeps = {
  readonly store: Store;
  readonly clock: Clock;
  readonly config: Config;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly tracker: TrackerFactory;
  readonly warn: (line: string) => void;
};

/** The `card_key` field of an event of a check that asks for it. */
function keyField(c: CheckCard, open: OpenConnection, card: string): { card_key?: string } {
  return c.withKey === true ? { card_key: keyIn(open, card) } : {};
}

/** The fields that tell the records of one check of one project (and repo) from the others. */
function scopeOf(
  project: string,
  c: { readonly repo?: string | undefined },
): Record<string, string> {
  return c.repo === undefined ? { project } : { project, repo: c.repo };
}

/** The read of the last filed card: whether it is open, or why it could not be read. */
export type LastCard = { readonly open: boolean } | { readonly error: string };

/**
 * Whether the last card a check filed for the project is still open. A card of a closed state
 * type is closed; every other card is open. The error holds the tracker error kind, or the
 * message of a thrown error.
 */
export async function lastCardOpen(
  store: Store,
  project: string,
  tracker: Tracker,
  event = "gate.cut-filed",
  /** The repo of a project with several repositories: each repo has its own last card. */
  repo?: string,
): Promise<LastCard> {
  const last = store.eventWhere(event, scopeOf(project, { repo }), "newest");
  if (last === null || typeof last.data.card !== "string") return { open: false };
  try {
    const found = await tracker.card(trackerId(last.data.card));
    if (!found.ok) return { error: found.error.kind };
    return { open: !isClosedType(found.value.state.type) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Records the read of the last card in the store and says whether to warn: true for an
 * unreadable card that has no open record with the same error text. A successful read closes
 * an open record with a `cleared` event and adds nothing otherwise.
 */
function warnsOnce(
  store: Store,
  scope: Record<string, string>,
  event: string,
  read: LastCard,
): boolean {
  const card = store.eventWhere(event, scope, "newest")?.data.card;
  if (typeof card !== "string") return "error" in read;
  const kind = `${event}-unreadable`;
  const prior = store.eventWhere(kind, { ...scope, card }, "newest");
  const isOpen = prior !== null && prior.data.state === "open";
  if (!("error" in read)) {
    if (isOpen) store.appendEvent(kind, { ...scope, card, state: "cleared" });
    return false;
  }
  if (isOpen && prior.data.error === read.error) return false;
  store.appendEvent(kind, { ...scope, card, state: "open", error: read.error });
  return true;
}

/** A card that a check files for a project, only while the last one it filed is closed. */
export type CheckCard = {
  /** The name of the check in a warning. */
  readonly check: string;
  /** The event kind that records each card of the check. */
  readonly event: string;
  readonly card: {
    readonly title: string;
    readonly description: string;
    readonly kind?: "bug" | "feature";
    readonly priority?: PriorityLevel;
  };
  /** Fields the event holds with the project and the card. */
  readonly data?: Readonly<Record<string, string>>;
  /**
   * The key of the repo that the record belongs to, for a project with several repositories:
   * each repo then has its own last card. The key is a field of every event of the check.
   */
  readonly repo?: string;
  /** True: each event of the check also holds `card_key`, the stored key of its card. */
  readonly withKey?: boolean;
  /** `current`: the card goes in the current milestone of the project; unset: in none. */
  readonly milestone?: "current";
  /**
   * A comment for the last card when it is still open; the event then names that card.
   * `mark` is a line of the body that no other comment of the check holds.
   */
  readonly comment?: { readonly body: string; readonly mark: string };
};

type FileDeps = Pick<GateDriftDeps, "store" | "config" | "env" | "tracker" | "warn">;

/** The start of a tracker write that has no record yet, or null. */
function unfinished(store: Store, scope: Record<string, string>, event: string): EventRow | null {
  const start = store.eventWhere(`${event}-start`, scope, "newest");
  const done = store.eventWhere(event, scope, "newest");
  return start !== null && (done === null || done.id < start.id) ? start : null;
}

/**
 * The card that the write of a start reached: the card with the comment that holds the mark,
 * or the open card of the project with the title. Null when the tracker has none, undefined
 * when it cannot be read.
 */
async function written(
  tracker: Tracker,
  trackerProject: string,
  start: EventRow,
): Promise<string | null | undefined> {
  const { card, mark, title } = start.data;
  if (typeof card === "string" && typeof mark === "string") {
    const found = await tracker.card(trackerId(card));
    if (!found.ok) return undefined;
    return found.value.comments.some((body) => body.includes(mark)) ? card : null;
  }
  const states = await tracker.states();
  if (!states.ok) return undefined;
  const open = states.value.filter((s) => !isClosedType(s.type));
  const cards = await tracker.cardsInStates(open.map((s) => s.id));
  if (!cards.ok) return undefined;
  return cards.value.find((c) => c.title === title && c.project === trackerProject)?.id ?? null;
}

/**
 * Settles a start that has no record. Null when the tracker does not hold its write, so the
 * check goes on. Else the check ends: `filed` is the card the record now names, or null for
 * a comment or a tracker that cannot be read.
 */
async function settle(
  deps: FileDeps,
  project: string,
  c: CheckCard,
  open: OpenConnection,
  trackerProject: string,
): Promise<{ filed: string | null } | null> {
  const { tracker } = open;
  const start = unfinished(deps.store, scopeOf(project, c), c.event);
  if (start === null) return null;
  const card = await written(tracker, trackerProject, start);
  if (card === null) return null;
  if (card === undefined) {
    deps.warn(`${c.check}: ${project}: the started write could not be read; none filed`);
    return { filed: null };
  }
  const data = z.record(z.string(), z.string()).catch({}).parse(start.data.data);
  deps.store.appendEvent(c.event, {
    ...scopeOf(project, c),
    card,
    ...keyField(c, open, card),
    ...data,
  });
  return { filed: typeof start.data.mark === "string" ? null : card };
}

/**
 * The current milestone of the project, as `card create` names it: the name is checked against
 * the tracker. Null when the project has none.
 */
async function currentMilestone(
  open: OpenConnection,
  store: Store,
  trackerProject: string,
): Promise<Result<string | null, CardError>> {
  // A card project other than the project's own has its own milestones.
  const { currentMilestone: _, ...rest } = open;
  const scoped = trackerProject === open.project ? open : { ...rest, project: trackerProject };
  const name = await resolveCurrentMilestone(scoped, store);
  if (!name.ok || name.value === null) return name;
  return checkMilestoneExists(open, trackerProject, name.value, true);
}

/** Adds the comment of a check to its last card, which is still open, and records it. */
async function commentOnLast(
  deps: FileDeps,
  project: string,
  c: CheckCard,
  open: OpenConnection,
): Promise<void> {
  const { tracker } = open;
  if (c.comment === undefined) return;
  const scope = scopeOf(project, c);
  const data = c.data ?? {};
  const card = String(deps.store.eventWhere(c.event, scope, "newest")?.data.card);
  deps.store.appendEvent(`${c.event}-start`, { ...scope, data, card, mark: c.comment.mark });
  const said = await tracker.comment(trackerId(card), c.comment.body);
  if (said.ok)
    deps.store.appendEvent(c.event, { ...scope, card, ...keyField(c, open, card), ...data });
  else deps.warn(`${c.check}: ${project}: comment not added (${said.error.kind})`);
}

/**
 * Files the card of a check for one project; the id, or null when none is filed. A start
 * event goes before each tracker write. A pass that finds a start with no record reads the
 * tracker first and records the write it finds, so a stopped pass makes no second write.
 */
export async function fileOnce(
  deps: FileDeps,
  project: string,
  c: CheckCard,
): Promise<string | null> {
  const open = openConnection(deps.config, project, deps.env, deps.tracker);
  if (!open.ok) {
    deps.warn(`${c.check}: ${project}: tracker not opened (${open.error.kind})`);
    return null;
  }
  const { tracker } = open.value;
  const trackerProject = cardProject(open.value, open.value.project, project);
  const settled = await settle(deps, project, c, open.value, trackerProject);
  if (settled !== null) return settled.filed;
  const scope = scopeOf(project, c);
  const read = await lastCardOpen(deps.store, project, tracker, c.event, c.repo);
  const warn = warnsOnce(deps.store, scope, c.event, read);
  if ("error" in read) {
    if (warn)
      deps.warn(
        `${c.check}: ${project}: the last filed card could not be read (${read.error}); none filed`,
      );
    return null;
  }
  const data = c.data ?? {};
  if (read.open) {
    await commentOnLast(deps, project, c, open.value);
    return null;
  }
  const target = await newCardTarget(open.value, trackerProject);
  if (!target.ok) {
    deps.warn(`${c.check}: ${project}: no card filed: ${describeCardError(target.error)}`);
    return null;
  }
  const milestone =
    c.milestone === undefined
      ? ok(null)
      : await currentMilestone(open.value, deps.store, trackerProject);
  if (!milestone.ok) {
    deps.warn(`${c.check}: ${project}: no card filed: ${describeCardError(milestone.error)}`);
    return null;
  }
  deps.store.appendEvent(`${c.event}-start`, { ...scope, data, title: c.card.title });
  const created = await tracker.createCard({
    ...c.card,
    project: trackerProject,
    milestone: milestone.value,
    ...teamAndParent(target.value),
  });
  if (!created.ok) {
    deps.warn(`${c.check}: ${project}: card not filed (${created.error.kind})`);
    return null;
  }
  deps.store.appendEvent(c.event, {
    ...scope,
    card: created.value.id,
    ...keyField(c, open.value, created.value.id),
    ...data,
  });
  return created.value.id;
}

type Drift = {
  readonly median: number;
  readonly target: number;
  readonly recent: Passing[];
  readonly baseline: Passing[];
};

/** The drift of a project's gate, or null when it holds. */
export function driftOf(events: readonly Passing[], g: GateCheck, now: number): Drift | null {
  const recent = events.filter((p) => p.at >= now - DAY_MS && p.at <= now);
  if (recent.length < g.minVerifies) return null;
  const baseline = events.filter((p) => p.at >= now - 7 * DAY_MS && p.at < now - 6 * DAY_MS);
  const m = median(recent.map((p) => p.gate));
  const alert = (g.ceilingS * g.alertPercent) / 100;
  const grown =
    baseline.length >= g.minVerifies
      ? median(baseline.map((p) => p.gate)) * (1 + g.growthPercent / 100)
      : null;
  if (m <= alert && (grown === null || m <= grown)) return null;
  return { median: m, target: grown !== null && grown < alert ? grown : alert, recent, baseline };
}

/** Files the Cut card of one drifting project; null when none is filed. */
function fileCut(
  deps: GateDriftDeps,
  project: string,
  drift: Drift,
  g: GateCheck,
): Promise<string | null> {
  return fileOnce(deps, project, {
    check: "gate check",
    event: "gate.cut-filed",
    card: {
      title: `Cut the test time: gate median ${s1(drift.median)} s (ceiling ${g.ceilingS} s)`,
      description: cardBody(project, drift.target, drift.recent, drift.baseline, g.minVerifies),
    },
  });
}

/**
 * One gate-time check: files one card for each project whose gate drifts and whose last
 * such card is closed. Returns the filed card ids. Sends no message and starts no session.
 */
async function checkGateDrift(deps: GateDriftDeps): Promise<string[]> {
  const g = gateCheck(deps.config);
  const checkedAt = deps.clock.now();
  const passing = passingByProject(deps.store, checkedAt);
  const filed: string[] = [];
  for (const [project, def] of Object.entries(deps.config.projects ?? {})) {
    if (def.connection === undefined) continue;
    const events = passing.get(project) ?? [];
    const drift = driftOf(events, g, checkedAt);
    if (drift === null) continue;
    const id = await fileCut(deps, project, drift, g);
    if (id !== null) filed.push(id);
  }
  return filed;
}

/** True when the newest `gate.checked` event is younger than the interval. */
function gateCheckFresh(store: Store, clock: Clock, config: Config): boolean {
  const last = Math.max(0, ...store.eventsOfKind("gate.checked").map((e) => e.at));
  return last > 0 && clock.now() - last < gateCheck(config).intervalHours * HOUR_MS;
}

/** The gate-time check of one poll: nothing when the last check is young, else check and record it. */
export async function runGateCheck(deps: GateDriftDeps): Promise<void> {
  if (gateCheckFresh(deps.store, deps.clock, deps.config)) return;
  const filed = await checkGateDrift(deps);
  deps.store.appendEvent("gate.checked", { filed });
}
