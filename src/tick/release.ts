import { HQ_MACHINE, releaseMachines } from "../core/config.ts";
import type { EventRow } from "../core/store.ts";
import { compareVersions } from "../machines/sync.ts";
import { releasePolicyOf } from "../sessions/roles.ts";
import { describeSessionError } from "../sessions/runner.ts";
import {
  type FlagWritten,
  messageOf,
  recordAct,
  recordError,
  recordFlag,
  type TickCtx,
} from "./pass.ts";
import { landedIn, tellReleaseCount } from "./release-count.ts";
import { type GateState, gateState, pinBackOf } from "./release-state.ts";

/** Wait (ms) after an attempt started before the next one may start. */
const RETRY_MS = 600_000;
/** An attempt with no end is failed after this long (ms). */
const OPEN_MS = 1_800_000;
/** Failed attempts in a row that stop the retries and raise a flag. */
const STREAK_LIMIT = 3;

const RELEASE_TITLE = /^Release (\d+\.\d+\.\d+)$/;

type Attempt = {
  readonly id: string;
  /** The event id of the reservation. */
  readonly event: number;
  readonly at: number;
  /** Null when no launch event was written: it counts as launched. */
  readonly launchError: string | null;
  readonly launched: boolean;
  readonly end: EventRow | null;
  readonly machines: readonly string[] | null;
};

type Result = { readonly machine: string; readonly result: string };

const text = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** A good result is `ok V`, `installed <old> -> V` or `kept <found> (newer than V)`. */
export const goodFor = (result: string, version: string): boolean =>
  result === `ok ${version}` ||
  (result.startsWith("installed ") && result.endsWith(` -> ${version}`)) ||
  (result.startsWith("kept ") && result.endsWith(` (newer than ${version})`));

/** Results that mean the machine needed no install: it is off. */
const SKIPPED: ReadonlySet<string> = new Set(["skipped (stopped)", "skipped (offline)"]);

export function resultsOf(e: EventRow): Result[] {
  const list = e.data.results;
  if (!Array.isArray(list)) return [];
  const out: Result[] = [];
  for (const item of list) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const machine = text(item.machine);
    const result = text(item.result);
    if (machine !== null && result !== null) out.push({ machine, result });
  }
  return out;
}

/**
 * The card of the newest merged release in the project's repo, with its version. A release
 * the gate rejected is skipped; with `acceptedOnly`, only an accepted release counts.
 */
export function wantedRelease(
  ctx: Pick<TickCtx, "store">,
  repo: string,
  state: GateState = gateState(ctx.store),
  acceptedOnly = false,
): { card: string; version: string } | null {
  const usable = (v: string): boolean =>
    !state.rejected.has(v) && (!acceptedOnly || state.accepted.has(v));
  let best: { card: string; version: string; at: number } | null = null;
  for (const row of ctx.store.listCards()) {
    if (row.repo !== repo || row.merge_time === null) continue;
    const title = ctx.store.latestCardText(row.card_id)?.title;
    const m = title === undefined ? null : RELEASE_TITLE.exec(title);
    if (m?.[1] === undefined || !usable(m[1])) continue;
    if (best === null || row.merge_time > best.at)
      best = { card: row.card_id, version: m[1], at: row.merge_time };
  }
  return best === null ? null : { card: best.card, version: best.version };
}

/**
 * The cards of `repo` that merged after the newest merged `Release <version>` card, newest
 * last, without the cards whose landing commit is in the tag `v<version>`: they merged after
 * the release card but before the tag was cut. Release cards are not counted. With no tag,
 * or no `inTag` seam, every card after the release card counts.
 * @public Tests read the count and the cards directly.
 */
export async function releaseDue(
  ctx: Pick<TickCtx, "store" | "seams">,
  repo: string,
): Promise<{ count: number; cards: string[] }> {
  const last = wantedRelease(ctx, repo);
  const cut =
    last === null
      ? -1
      : (ctx.store.listCards().find((r) => r.card_id === last.card)?.merge_time ?? -1);
  // A card that landed but is not Done has no merge time yet: its stored landing time counts.
  const landedAt = (r: { card_id: string; merge_time: number | null }): number | null =>
    r.merge_time ?? ctx.store.landingTime(r.card_id);
  const merged = ctx.store
    .listCards()
    .map((r) => ({ id: r.card_id, sha: landedIn(ctx, r, repo), at: landedAt(r) }))
    .filter((r) => r.sha !== undefined && r.at !== null && r.at > cut)
    .filter((r) => !RELEASE_TITLE.test(ctx.store.latestCardText(r.id)?.title ?? ""))
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || (a.id < b.id ? -1 : 1));
  let cards = merged.map((r) => r.id);
  const inTag = ctx.seams.inTag;
  if (last !== null && inTag !== undefined && cards.length > 0) {
    // Each card's commit in this repo: the tag of this repo holds no commit of another one.
    const landed = new Map<string, string>();
    for (const r of merged) if (typeof r.sha === "string") landed.set(r.id, r.sha);
    // A lookup that errors leaves the count as it was.
    const held = await inTag(repo, last.version, [...landed.values()]).catch(() => null);
    if (held !== null) {
      const heldSet = new Set(held);
      cards = cards.filter((c) => !heldSet.has(landed.get(c) ?? ""));
    }
  }
  return { count: cards.length, cards };
}

/**
 * True when a `Release <version>` card is open: started in the project's repo and not merged,
 * or on the project's connection and not merged, done or canceled.
 */
function releaseOpen(ctx: Pick<TickCtx, "store" | "config">, project: string): boolean {
  const repo = ctx.config.projects?.[project]?.repo;
  const connection = ctx.config.projects?.[project]?.connection;
  const merged = new Set<string>(
    ctx.store.listCards().flatMap((r) => (r.merge_time === null ? [] : [r.card_id])),
  );
  const titled = (card: string): boolean =>
    RELEASE_TITLE.test(ctx.store.latestCardText(card)?.title ?? "");
  const tracker = ctx.store.listTrackerCards();
  const over = (c: { linear_id: string }): boolean => {
    const stage = ctx.store.cardStage(c.linear_id);
    return stage === "done" || stage === "canceled";
  };
  // A release card that was started in this repo, has not merged, and is not done or canceled.
  const started = ctx.store
    .listCards()
    .some(
      (r) =>
        r.repo === repo &&
        r.merge_time === null &&
        titled(r.card_id) &&
        !tracker.some(
          (c) =>
            c.connection === connection && String(c.linear_id) === String(r.card_id) && over(c),
        ),
    );
  if (started) return true;
  return tracker.some(
    (c) =>
      c.connection === connection &&
      RELEASE_TITLE.test(c.title) &&
      !merged.has(c.linear_id) &&
      !over(c),
  );
}

/** True when the repo has `release.mode: merge`: a landing deploys, so no release card exists. */
const deploysOnMerge = (repo: string): boolean => releasePolicyOf(repo).mode === "merge";

/** The most merged cards that wait for a release before the TL is told. */
const DUE_COUNT = 3;

/** The least time (ms) between two release-due tells of one project. */
const DUE_INTERVAL_MS = 86_400_000;

/**
 * Rule: tells the TL at most once per 24 hours per project when 3 or more functional cards
 * merged since the last release card and no release card is open. The per-card key stays as
 * the receipt. A project with no connection gets no
 * tell and no act. The `release-due:<project>:<card>:<count>` act is the receipt (decision D3: no new
 * event kind). It is written after the tell, as `tellFailure` does, so a failed tell is
 * tried again on the next pass. A repo with `release.mode: merge` gets no tell.
 */
export async function tellReleaseDue(
  ctx: Pick<TickCtx, "config" | "store" | "tally" | "failed" | "tell" | "seams"> & {
    readonly life: { readonly clock: { now(): number } };
  },
  project: string,
): Promise<void> {
  const repo = ctx.config.projects?.[project]?.repo;
  if (repo === undefined || ctx.config.projects?.[project]?.connection === undefined) return;
  if (deploysOnMerge(repo)) return;
  const due = await releaseDue(ctx, repo);
  const newest = due.cards.at(-1);
  if (due.count < DUE_COUNT || newest === undefined || releaseOpen(ctx, project)) return;
  // The count is in the key, so a new merge that ties with the newest one in time still
  // permits a new tell.
  const key = `release-due:${project}:${newest}:${due.count}`;
  if (ctx.store.hasTickAct(key)) return;
  const last = ctx.store.latestTickActWithPrefix(`release-due:${project}:`);
  if (last !== null && ctx.life.clock.now() - last.at < DUE_INTERVAL_MS) return;
  const line = `devd tick: a release is due: ${due.count} cards merged since the last release: ${due.cards.join(", ")}`;
  try {
    const res = await ctx.tell(
      ["tell", `tl:${project}`, line],
      undefined,
      undefined,
      "release-due",
    );
    if (res.exitCode !== 0) {
      const why = (res.stderr || res.stdout).trim();
      recordError(
        ctx,
        project,
        newest,
        "record",
        `tell tl:${project} failed (exit ${res.exitCode}): ${why}`,
      );
      return;
    }
  } catch (e) {
    recordError(ctx, project, newest, "record", e);
    return;
  }
  recordAct(ctx, project, { key, card: newest, session: null, action: "release-due" });
}

function attemptsOf(ctx: TickCtx, version: string, syncs: readonly EventRow[]): Attempt[] {
  const launches = ctx.store.eventsOfKind("tick.sync-launch");
  return ctx.store
    .eventsOfKind("tick.sync-attempt")
    .filter((e) => e.data.version === version)
    .map((e) => {
      const id = text(e.data.attempt) ?? "";
      const launch = launches.findLast((l) => l.data.attempt === id);
      return {
        id,
        event: e.id,
        at: e.at,
        launched: launch === undefined || launch.data.launched === true,
        launchError: launch === undefined ? null : (text(launch.data.error) ?? "unknown error"),
        end: syncs.find((s) => s.data.attempt === id) ?? null,
        machines:
          Array.isArray(e.data.machines) && e.data.machines.every((m) => typeof m === "string")
            ? e.data.machines
            : null,
      };
    });
}

/** Why the attempt failed, as the line detail, or null when it did not fail. */
function failure(a: Attempt, machines: readonly string[], now: number, version: string) {
  if (!a.launched) return `launch failed: ${a.launchError}`;
  if (a.end === null) return now - a.at >= OPEN_MS ? `no result after ${OPEN_MS / 1000} s` : null;
  const results = resultsOf(a.end);
  const bad: string[] = [];
  for (const machine of machines) {
    const r = results.find((x) => x.machine === machine)?.result;
    if (r === undefined) bad.push(`${machine}: no result`);
    else if (!goodFor(r, version) && !SKIPPED.has(r)) bad.push(`${machine}: ${r}`);
  }
  return bad.length === 0 ? null : bad.join("; ");
}

/** The machines that are needed: not covered, and not stopped or stopping. */
function neededMachines(
  ctx: Pick<TickCtx, "store" | "version">,
  machines: readonly string[],
  version: string,
  state: GateState,
): string[] {
  // After a reject only the results of the rollback count: a worker's install of the target
  // from before the rejected span says nothing about whether the worker was rolled back.
  const syncs = ctx.store
    .eventsOfKind("machine.sync")
    .filter((e) => e.data.version === version && e.id > state.rejectedAt);
  const covered = (machine: string): boolean =>
    machine === HQ_MACHINE
      ? (compareVersions(ctx.version, version) ?? -1) >= 0 && !state.rejected.has(ctx.version)
      : syncs.some((e) =>
          resultsOf(e).some((r) => r.machine === machine && goodFor(r.result, version)),
        );
  // A worker whose newest result for `version` is offline waits for its next spawn's sync.
  const newest = (machine: string): string | undefined =>
    syncs
      .flatMap(resultsOf)
      .filter((r) => r.machine === machine)
      .at(-1)?.result;
  const offline = (machine: string): boolean => newest(machine) === "skipped (offline)";
  return machines.filter((machine) => {
    if (covered(machine)) return false;
    if (machine === HQ_MACHINE) return true;
    if (offline(machine)) return false;
    const state = ctx.store.getMachinePower(machine)?.state;
    return state !== "stopped" && state !== "stopping";
  });
}

type Plan = {
  readonly attempts: readonly Attempt[];
  readonly details: ReadonlyMap<string, string | null>;
  readonly open: boolean;
  /** The failed attempts since the last success or a person's own run. */
  readonly streak: readonly Attempt[];
};

function planOf(ctx: TickCtx, machines: readonly string[], version: string): Plan {
  const now = ctx.life.clock.now();
  const syncs = ctx.store.eventsOfKind("machine.sync").filter((e) => e.data.version === version);
  const attempts = attemptsOf(ctx, version, syncs);
  const explicit = ctx.config.release?.sync_machines !== undefined;
  const cohort = attempts.filter((a) =>
    a.machines === null
      ? !explicit
      : JSON.stringify([...a.machines].sort()) === JSON.stringify([...machines].sort()),
  );
  const details = new Map<string, string | null>();
  for (const a of attempts) details.set(a.id, failure(a, machines, now, version));
  const failed = (a: Attempt): boolean => details.get(a.id) !== null;
  const cut = Math.max(
    0,
    ...cohort.filter((a) => !failed(a) && a.end !== null).map((a) => a.event),
    ...syncs.filter((e) => e.data.attempt === null).map((e) => e.id),
  );
  return {
    attempts: cohort,
    details,
    open: attempts.some((a) => !failed(a) && a.end === null),
    streak: cohort.filter((a) => failed(a) && a.event > cut),
  };
}

/** Reserves an attempt, launches `devd machine sync`, and records the launch result. */
async function launch(ctx: TickCtx, version: string): Promise<void> {
  const id = crypto.randomUUID();
  ctx.store.appendEvent("tick.sync-attempt", {
    version,
    attempt: id,
    machines: releaseMachines(ctx.config),
  });
  let error: string | null = null;
  try {
    const res = await ctx.life.runner.detach(["machine", "sync", version, "--attempt", id]);
    if (!res.ok) error = describeSessionError(res.error);
  } catch (e) {
    error = messageOf(e);
  }
  ctx.store.appendEvent("tick.sync-launch", { attempt: id, launched: error === null, error });
}

/**
 * False only when GitHub says the release is not published yet: an attempt would fail. A failed
 * lookup is recorded and counts as published, so real failures still reach the 3-failure flag.
 */
async function isPublished(
  ctx: TickCtx,
  project: string,
  card: string,
  repo: string,
  version: string,
): Promise<boolean> {
  const published = ctx.seams.published;
  if (published === undefined) return true;
  try {
    return await published(repo, version);
  } catch (e) {
    recordError(ctx, project, card, "published", e);
    return true;
  }
}

/**
 * The release a pass syncs to, or null. While HQ runs a rejected version the target is the
 * newest accepted release, paused or not. The pin-back waits for a person when the stores of the
 * two releases differ (D8).
 */
function syncTarget(
  ctx: TickCtx,
  repo: string,
  state: GateState,
): { card: string; version: string } | null {
  const pinning = state.rejected.has(ctx.version);
  if (state.paused && !pinning) return null;
  const release = wantedRelease(ctx, repo, state, pinning);
  if (release === null) return null;
  if (pinning && pinBackOf(state, ctx.version, release.version).kind === "blocked") return null;
  return release;
}

/**
 * Rule: after a `Release <version>` card merged, runs `devd machine sync <version>` until HQ
 * and every running machine have that version, and flags 3 failed attempts in a row. A repo
 * with `release.mode: merge` gets no sync and no release-count tell: its deploy command installs.
 */
export async function syncRelease(
  ctx: TickCtx,
  project: string,
  flags: FlagWritten[],
): Promise<void> {
  const cfg = ctx.config;
  if (cfg.tick?.release_project !== project) return;
  const repo = cfg.projects?.[project]?.repo;
  if (repo !== undefined && deploysOnMerge(repo)) return;
  await tellReleaseCount(ctx, project);
  const state = gateState(ctx.store);
  const release = repo === undefined ? null : syncTarget(ctx, repo, state);
  if (release === null) return;
  const { version, card } = release;
  const machines = releaseMachines(cfg);
  if (neededMachines(ctx, machines, version, state).length === 0) return;

  const plan = planOf(ctx, machines, version);
  const first = plan.streak[0];
  const last = plan.streak.at(-1);
  if (plan.streak.length >= STREAK_LIMIT && first !== undefined && last !== undefined) {
    const flag = recordFlag(ctx, project, {
      card,
      key: `sync:${version}:${first.event}`,
      text: `machine sync to ${version} failed 3 times: ${plan.details.get(last.id)}`,
    });
    if (flag !== null) flags.push(flag);
    return;
  }
  const newest = plan.attempts.at(-1);
  const recent = newest !== undefined && ctx.life.clock.now() - newest.at < RETRY_MS;
  if (plan.open || recent) return;
  if (repo !== undefined && !(await isPublished(ctx, project, card, repo, version))) return;
  await launch(ctx, version);
}
