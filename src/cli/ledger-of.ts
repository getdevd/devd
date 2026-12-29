import { homedir } from "node:os";
import { join } from "node:path";
import {
  type Config,
  devdHome,
  type ReviewerSlot,
  type ReviewKind,
  reviewersOf,
  reviewUnset,
} from "../core/config.ts";
import { type EventSink, localSink } from "../core/events.ts";
import { anyLeadPolicy, leadReviewers, reviewLeadLane } from "../core/lead-policy.ts";
import { MemoryLogger } from "../core/log.ts";
import { err, ok, type Result } from "../core/result.ts";
import { isEmRole } from "../core/role-rank.ts";
import { describeStoreError, HQ_OWNED, Store, type StoreOpenHooks } from "../core/store.ts";
import type { ReviewLedger } from "../gates/review/gate.ts";
import { LATEST_MODEL } from "../gates/review/reviewer.ts";
import { callerOf } from "../messages/address.ts";
import { codexLoggedIn } from "../sessions/codex/login.ts";
import { hqLedger, type LandedLedger, localLedger } from "../ship/ledger.ts";
import { type IncidentLedger, localIncidents } from "../tick/base-red.ts";
import type { HqStages } from "../trackers/stage.ts";
import { type CliDeps, noticeOf } from "./deps.ts";
import { hqCallOf, hqStore } from "./hq-call.ts";
import { hqEventSink } from "./hq-events.ts";
import { hqIncidents } from "./hq-incidents.ts";
import { HQ_OPS, ReviewSettings, StageCardResult } from "./hq-ops.ts";
import { hqReviewLedger } from "./hq-review-ledger.ts";
import { callerEnv } from "./session-project.ts";

/**
 * How a command opens its store: on a worker the HQ-owned tables refuse a local write.
 * On HQ nothing is guarded.
 */
export function storeHooksOf(deps: CliDeps): StoreOpenHooks {
  return hqCallOf(deps) === null ? {} : { hqOwned: HQ_OWNED };
}

/** The ledger a command uses: HQ's when `hqCallOf` is set, else the local store. */
export function ledgerOf(deps: CliDeps, store: Store, project?: string): LandedLedger {
  const call = hqCallOf(deps);
  return call === null ? localLedger(store, project) : hqLedger(call, deps.clock);
}

/** Where the review budget and verdicts live: HQ's store when `hqCallOf` is set, else the local one. */
export function reviewLedgerOf(deps: CliDeps, store: Store): ReviewLedger {
  const call = hqCallOf(deps);
  return call === null ? store : hqReviewLedger(call, deps.clock);
}

/** Where the incidents of a red base live: HQ's store when `hqCallOf` is set, else the local one. */
export function incidentsOf(deps: CliDeps, store: Store): IncidentLedger {
  const call = hqCallOf(deps);
  return call === null ? localIncidents(store) : hqIncidents(call, deps.clock);
}

/**
 * Where a command logs its events: HQ's store when `hqCallOf` is set, else the local one.
 * `retryWaitsMs` sends an event HQ did not answer for again; see `hqEventSink`.
 */
export function eventsOf(
  deps: CliDeps,
  store: Store,
  retryWaitsMs: readonly number[] = [],
): EventSink {
  const call = hqCallOf(deps);
  return call === null
    ? localSink(store)
    : hqEventSink(call, deps.clock, (line) => noticeOf(deps)(line), retryWaitsMs);
}

/** On a worker (`hqCallOf` is set), the way to HQ's store for stage changes; else null. */
export function hqStagesOf(deps: CliDeps): HqStages | null {
  const call = hqCallOf(deps);
  if (call === null) return null;
  return {
    warn: (line) => noticeOf(deps)(line),
    send: async (data) => {
      const res = await hqStore(call, deps.clock, HQ_OPS, "stageCard", data);
      if (!res.ok) return res.error.message;
      // HQ keeps a stage that moved on since the worker read it.
      const taken = StageCardResult.parse(res.value);
      return taken.changed || taken.stage === data.to ? null : { held: taken.stage };
    },
  };
}

/** A model name that belongs to the other review tool: the drift a mixed config makes. */
function misfit(settings: ReviewerSlot): boolean {
  const { tool, model } = settings;
  if (model === null || model === LATEST_MODEL) return false;
  return tool === "claude" ? /^(gpt-|o\d|codex)/i.test(model) : /^claude-/i.test(model);
}

function localReviewers(
  deps: CliDeps,
  config: Config,
  kind: ReviewKind,
  project?: string | null,
  card?: string,
): Result<{ readonly slots: readonly ReviewerSlot[]; readonly fallback: boolean }, string> {
  const fallback = () => ok({ slots: reviewersOf(config, kind), fallback: true });
  if (card === undefined || config.projects === undefined) return fallback();
  const store = Store.openIn(devdHome(deps.env), config, deps.clock);
  if (!store.ok) return err(describeStoreError(store.error));
  try {
    const caller = callerOf(callerEnv(deps.env), store.value);
    if (!caller.ok) return anyLeadPolicy(config, store.value, card) ? caller : fallback();
    const session =
      caller.value.kind === "session" ? store.value.getSession(caller.value.from) : null;
    const lane = reviewLeadLane(config, store.value, card, {
      requested: project,
      sessionLane: session?.project,
      boundCard: caller.value.kind === "key" ? caller.value.card : session?.card_id,
      owner: caller.value.kind === "owner" || isEmRole(session?.role),
    });
    if (!lane.ok) return lane;
    const slots = leadReviewers(config, store.value, lane.value, card, kind);
    return slots === undefined ? fallback() : ok({ slots, fallback: false });
  } finally {
    store.value.close();
  }
}

/** Whether the user's own Codex is logged in; a failed probe is false (the probe has its own timeout). */
async function codexReady(deps: CliDeps): Promise<boolean> {
  try {
    return await (deps.codexLogin?.() ??
      codexLoggedIn(deps.env.CODEX_HOME ?? join(deps.env.HOME ?? homedir(), ".codex"), deps.env, {
        clock: deps.clock,
        logger: new MemoryLogger(deps.clock),
      }));
  } catch {
    return false;
  }
}

/** The tool that wrote the card: the newest builder session's `launch_runner`, else `claude`. */
function engineerToolOf(
  deps: CliDeps,
  config: Config,
  card: string | undefined,
): "claude" | "codex" {
  if (card === undefined) return "claude";
  const store = Store.openIn(devdHome(deps.env), config, deps.clock);
  if (!store.ok) return "claude";
  try {
    return store.value.newestEngineerSession(card, true)?.launch_runner ?? "claude";
  } finally {
    store.value.close();
  }
}

/**
 * The default code reviewers of a one-machine install: the tool that did not write the card
 * first, when Codex is logged in; else Claude alone, so a missing Codex is never called.
 */
async function otherToolReviewers(
  deps: CliDeps,
  config: Config,
  card: string | undefined,
): Promise<readonly ReviewerSlot[]> {
  if (!(await codexReady(deps))) return [{ tool: "claude", model: null }];
  const claude: ReviewerSlot = { tool: "claude", model: null };
  const codex: ReviewerSlot = { tool: "codex", model: null };
  return engineerToolOf(deps, config, card) === "codex" ? [claude, codex] : [codex, claude];
}

async function readReviewSettings(
  deps: CliDeps,
  config: Config,
  kind: ReviewKind,
  project?: string | null,
  card?: string,
): Promise<Result<ReviewSettings, string>> {
  const call = hqCallOf(deps);
  if (call !== null) {
    const remote = await hqStore(call, deps.clock, HQ_OPS, "reviewSettings", {
      kind,
      ...(project === undefined ? {} : { evidence_project: project }),
      ...(card === undefined ? {} : { evidence_card: card }),
    });
    return remote.ok ? ok(ReviewSettings.parse(remote.value)) : err(remote.error.message);
  }
  const local = localReviewers(deps, config, kind, project, card);
  if (!local.ok) return local;
  const slots =
    local.value.fallback && kind === "code" && reviewUnset(config)
      ? await otherToolReviewers(deps, config, card)
      : local.value.slots;
  const [first, ...rest] = slots;
  return ok({
    tool: first?.tool ?? "claude",
    model: first?.model ?? null,
    ...(rest.length > 0 ? { rest } : {}),
  });
}

/**
 * The review tool and model a command uses. On a worker (`hqCallOf` is set) they are HQ's:
 * a worker's own config may name others, and the review budget is HQ's. A failed HQ call is
 * an error, never a fall back to the local config, which would hide the drift. A model that
 * belongs to the other tool is an error too.
 */
export async function reviewSettingsOf(
  deps: CliDeps,
  config: Config,
  kind: ReviewKind = "default",
  evidenceProject?: string | null,
  evidenceCard?: string,
): Promise<Result<ReviewSettings, string>> {
  const settings = await readReviewSettings(deps, config, kind, evidenceProject, evidenceCard);
  if (!settings.ok) return settings;
  for (const slot of reviewSlotsOf(settings.value))
    if (misfit(slot))
      return err(`review model ${slot.model} does not fit review tool ${slot.tool}`);
  return settings;
}

/** The model a reviewer is built with: the named one, or the tool's latest. */
export function reviewModelOf(settings: { readonly model: string | null }): string {
  return settings.model ?? LATEST_MODEL;
}

/** Every reviewer of the settings, first to last. */
export function reviewSlotsOf(settings: ReviewSettings): readonly ReviewerSlot[] {
  return [{ tool: settings.tool, model: settings.model }, ...(settings.rest ?? [])];
}
