import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { currentCallScope, inCallScope } from "../core/call-scope.ts";
import { renderRecord } from "../core/card-criteria.ts";
import { classOfCardText } from "../core/card-sections.ts";
import { type Cancel, type Clock, systemClock } from "../core/clock.ts";
import { type Config, HQ_MACHINE, isLegacyLaunch, runnerRefusal } from "../core/config.ts";
import { clockDeadline } from "../core/deadline.ts";
import { type DesignRead, designInMessage, renderDesign } from "../core/design-doc.ts";
import { CardId } from "../core/ids.ts";
import { issueAllowlistRefusal } from "../core/issue-allowlist.ts";
import { acquireLock, describeLockError, type Lock } from "../core/locks.ts";
import type { Logger } from "../core/log.ts";
import {
  type MachineCheckResult,
  machineNeedSpecs,
  recordMachineChecks,
  runMachineNeeds,
  shellRunner,
  toolsOf,
} from "../core/needs.ts";
import { policyLock } from "../core/policy-lock.ts";
import { heldRefusal } from "../core/provider-hold.ts";
import * as core from "../core/refusal.ts";
import { NONE, type Refusal, type RefusalEntry } from "../core/refusal.ts";
import { confirmedVerifierProject } from "../core/repositories.ts";
import { assertNever, err, ok, type Result } from "../core/result.ts";
import { type RunDeps, type RunError, type RunOutput, type RunRequest, run } from "../core/run.ts";
import { standaloneInstall } from "../core/stand-in.ts";
import {
  type NewestLanding,
  PENDING_ROW_RUNTIME,
  type SessionRow,
  type Store,
  type WorktreeRow,
} from "../core/store.ts";
import {
  keepSessionSecrets,
  readVerifierSecrets,
  type SecretReader,
} from "../core/verifier-secrets.ts";
import { VERSION } from "../core/version.ts";
import { recordVerifyStarted } from "../flow/rounds.ts";
import { endIncident, healthOf, recordLogin } from "../machines/health.ts";
import { hostLoad } from "../machines/host-load.ts";
import { cardRecords, cardWorkerHost } from "../pmv/pmv.ts";
import { newestRequest, rehearsalMessage, rehearsalRef, resultOf } from "../pmv/rehearsal.ts";
import { hasPostDeploy } from "../pmv/report.ts";
import type { StartRequest } from "../remote/start-request.ts";
import type { Transport } from "../remote/transport.ts";
import { StartReceiptRequest, type StartReply, type WorkerClient } from "../remote/worker.ts";
import { type GitRunner, gitRunner } from "../vcs/git.ts";
import { automaticFill, automaticPolicy } from "./automatic-admission.ts";
import { inspectExistingWorktree } from "./existing-worktree.ts";
import { withFirstPrompt } from "./first-prompt.ts";
import { markGone } from "./gone-check.ts";
import { hasLocalSupervisor, LOCAL_SUPERVISION } from "./local-supervisor.ts";
import {
  type CardFit,
  CLONE_FAILED_EVENT,
  CLONE_READY_EVENT,
  cloneFailuresOf,
  diskFullOf,
  fitOf,
  isSlotClone,
  type MachineLoad,
  NO_FIT,
  type Placement,
  type Probed,
  placeEngineer,
  placeEngineerStarting,
  reachableMachines,
  type SlotMachine,
  slotClones,
  takesEngineers,
  unhealthyOf,
} from "./place.ts";
import { lacksLogin } from "./preflight.ts";
import { currentProbe, isPendingRemoteStart, refOf } from "./ref.ts";
import { runnerFor } from "./remote-runner.ts";
import { flavorOfTarget, releasePolicyOf, writeRolePrompt } from "./roles.ts";
import { captureManifest } from "./run-manifest.ts";
import {
  describeSessionError,
  type EngineerLaunch,
  type SessionError,
  type SessionRef,
  type SessionRunner,
  type SessionTarget,
  segmentReaderOf,
  sessionName,
  testSessionOf,
} from "./runner.ts";
import { hashSessionSecret, newSessionSecret } from "./secret.ts";
import { prepareWorktree } from "./setup.ts";
import {
  makeVerifierCheckouts,
  recordCheckout,
  type VerifierCheckout,
  verifierCheckoutPath,
} from "./verifier-checkout.ts";
import { type LandedCommit, REHEARSAL_PROMPT, verifierMessage } from "./verifier-message.ts";
import { verifierTrackerKey } from "./verifier-tracker-key.ts";
import { withWaitingMessages } from "./waiting-start.ts";

/** The deps of a setup that ensures the recipes the card names on its `tools:` line. */
function withNeeds<D extends { readonly store: Store }>(deps: D, card: string) {
  const names = toolsOf(deps.store.latestCardText(card)?.description ?? "");
  return { ...deps, needs: { store: deps.store, names } };
}

import type { Slot, SlotError, SlotLedger } from "./slots.ts";
import type { StandaloneLimits } from "./standalone-slots.ts";
import {
  builtWorktreePath,
  cardWorktree,
  cloneRoot,
  git,
  type MadeWorktree,
  makeCardWorktree,
  undoCardWorktree,
  worktreeBranch,
} from "./worktree.ts";

/** Sessions start on HQ, this machine, until devd runs sessions on other machines. */
export const HQ = HQ_MACHINE;

/**
 * Long enough for a second spawn to wait behind the first, which holds the lock for its
 * worktree setup plus at most 34 s of reconcile, version check and startup polls.
 */
const SPAWN_LOCK_TIMEOUT_MS = 120_000;

export type SpawnRequest = {
  /** Set by `spawnSession` for a verifier: the design its first message holds. Never from a caller. */
  readonly verifierDesign?: DesignRead | undefined;
  /** Runs under the sessions lock, before the reservation; a text refuses the start. */
  readonly startGate?: (() => Promise<string | null>) | undefined;
  readonly localSupervision?: boolean;
  readonly machine?: string | undefined;
  readonly existingWorktree?: string | undefined;
  readonly cloneRoot?: string | undefined;
  readonly repoKey?: string | undefined;
  /** Every repo of a card of several repositories, the primary first; absent for one repo. */
  readonly repos?: readonly { readonly key: string; readonly path: string }[] | undefined;
  readonly target: SessionTarget;
  /** The first message; a role default when absent. */
  readonly prompt: string | undefined;
  /** The card text, for an Engineer: added to the first message, after its first line. */
  readonly brief?: string | undefined;
  /** Makes the card text; called once the spawn has passed its limits, so a refusal writes nothing. */
  readonly makeBrief?: (() => Promise<string | undefined>) | undefined;
  /** Where `devd spawn` runs: the TL's and EM's working directory, and the card's repo. */
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Who asked for the start: the tick (with its rule), a session id or `owner`. Default `owner`. */
  readonly by?: { readonly by: string; readonly rule?: string } | undefined;
  /** The session id the caller chose; a runner start with it is safe to repeat. */
  readonly sessionId?: string | undefined;
  /** The placeholder row of a start held under the lock; the runner's own row replaces it. */
  readonly reservation?: string | undefined;
  /** The repo an Engineer's card belongs to, for its `cards` row. */
  readonly repo: string | null;
  /** The project an Engineer's card belongs to, so its exit can tell that project's TL. */
  readonly project?: string | null | undefined;
  /** An Engineer is never placed on HQ. */
  readonly noHq?: boolean | undefined;
  /**
   * Set only by the worker for a start HQ already placed: the worker skips the HQ Engineer
   * cap that applies when no machines are listed. `spawnSession` drops it.
   */
  readonly placedBy?: "hq" | undefined;
  /**
   * Set when the Engineer's card adds a store migration. `finished` holds the other
   * migration cards the tracker showed done or canceled before the lock was taken.
   */
  readonly migration?: { readonly finished: ReadonlySet<string> } | undefined;
  /** Tools added to an Engineer's own; the caller checked them against the config. */
  readonly extraTools?: string[];
  /** The model of an Engineer; the caller checked it against the config. */
  readonly model?: string;
  readonly launch?: EngineerLaunch;
  /** Start the Tester: an Engineer session with the Tester prompt. */
  readonly tester?: boolean;
  /** Start the verifier: an Engineer-role session with the verifier prompt, in its own detached checkout. */
  readonly verifier?: boolean;
  /** With `verifier`: the `seq` of the landing to verify; the newest landing when unset. */
  readonly landingSeq?: number | undefined;
  /** With `verifier`: a rehearsal of the live checks of the open request, on the branch commit; no landing. */
  readonly rehearse?: boolean | undefined;
  /** Set only when HQ has confirmed the card and its staging project. */
  readonly verifierStagingProject?: string | undefined;
  /** The verifier's secret values, read by `spawnSession`; never set by a caller. */
  readonly verifierSecrets?: Readonly<Record<string, string>> | undefined;
  readonly expectedLandingCommit?: string | undefined;
  /** With `verifier`: the landed commits to check out, set by devd, never by the caller. */
  readonly verifierCheckout?: VerifierCheckout | undefined;
};

/**
 * The request with the machine its card's criteria name, as if the spawn named it: the one
 * machine of the config other than HQ that the card's named-host criteria name, since only an
 * Engineer there can post their proof. An existing worktree is then looked for on that
 * machine. An explicit machine, a card with no such host or with two of them leave the request
 * as it is.
 */
export function withCardHost(
  req: SpawnRequest,
  store: Pick<Store, "criteriaOf">,
  machines: Config["machines"],
): SpawnRequest {
  const { target } = req;
  if (target.role !== "engineer" || req.machine !== undefined) return req;
  const host = cardWorkerHost(cardRecords(store, target.card), machines ?? {});
  return host === null ? req : { ...req, machine: host };
}

/** The request with its chosen tools and model on its Engineer target. */
function withChoice(req: SpawnRequest): SpawnRequest {
  const { target } = req;
  if (
    target.role !== "engineer" ||
    (req.extraTools === undefined &&
      req.model === undefined &&
      req.tester === undefined &&
      req.launch === undefined &&
      req.verifier === undefined)
  )
    return req;
  return {
    ...req,
    target: {
      ...target,
      ...(req.extraTools === undefined ? {} : { extraTools: req.extraTools }),
      ...(req.model === undefined ? {} : { model: req.model }),
      ...(req.launch === undefined ? {} : { launch: req.launch }),
      ...(req.tester === undefined ? {} : { tester: true }),
      ...(req.verifier === undefined ? {} : { verifier: true }),
    },
  };
}

/** The row fields that keep a target's chosen tools and model for its resumes. */
export function choiceFields(target: SessionTarget): {
  extra_tools?: string[];
  launch_model?: string;
  launch_runner?: EngineerLaunch["runner"];
  launch_provider?: string;
  tester?: true;
  verifier?: true;
} {
  if (target.role !== "engineer") return {};
  return {
    ...(target.tester === true ? { tester: true } : {}),
    ...(target.verifier === true ? { verifier: true } : {}),
    ...(target.extraTools === undefined ? {} : { extra_tools: [...target.extraTools] }),
    ...(target.model === undefined ? {} : { launch_model: target.model }),
    ...(target.launch === undefined
      ? {}
      : { launch_runner: target.launch.runner, launch_provider: target.launch.provider }),
  };
}

export type SpawnDeps = {
  readonly store: Store;
  /**
   * Set on a standalone install only: whether `engineer_runners.codex` is set and whether the
   * main machine is macOS. A Codex Engineer then stays on the main machine or is refused.
   */
  readonly localCodex?: { readonly configured: boolean; readonly darwin: boolean } | undefined;
  /** Reads the approved design for a verifier start; absent means no design is sent. */
  readonly design?: (() => Promise<DesignRead | null>) | undefined;
  /** Reads a Secret Manager secret for `verifier_secrets`; absent means no read can be made. */
  readonly secretReader?: SecretReader | undefined;
  readonly projects?: Config["projects"];
  /** The config and environment a verifier start reads its project's tracker key with; absent means none. */
  readonly trackerKeys?:
    | { readonly config: Config; readonly env: Readonly<Record<string, string | undefined>> }
    | undefined;
  /** The budget of the gone check before a start. Default: `GONE_PASS_BUDGET_MS`. */
  readonly goneBudgetMs?: number | undefined;
  /** The deadline of each git command that makes the worktree (a test hook). Default: 60 s. */
  readonly worktreeGitTimeoutMs?: number | undefined;
  readonly runner: SessionRunner;
  /** The runner for a session on another machine; the gone check cleans those up with it. */
  readonly runnerFor?: ((machine: string) => SessionRunner) | undefined;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly lockDir: string;
  /** Where the role prompt files are written. */
  readonly rolesDir: string;
  /** Runs the worktree setup command. Default: run(). */
  readonly exec?:
    | ((req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>)
    | undefined;
  /**
   * The GitHub repo (owner/name) devd is released from: `DEVD_RELEASE_REPO` wins over
   * `release.repo`. A verifier moves only a clone whose origin is this repo to the release tag.
   */
  readonly releaseRepo?:
    | { readonly env?: string | undefined; readonly config?: string | undefined }
    | undefined;
  /** The config's machine list; absent means HQ is the only machine. */
  readonly machines?: Config["machines"];
  /** The total Engineer cap from the config; absent means none. */
  readonly maxEngineers?: number | undefined;
  /** True on a worker: HQ holds the provider holds and refuses a start before it reaches here. */
  readonly onWorker?: boolean | undefined;
  /** The limits of a standalone install (no `machines`, no `hq`); absent on any other install. */
  readonly standalone?: StandaloneLimits | undefined;
  /** Reaches the other machines, to see which answer. */
  readonly transport?: Transport | undefined;
  /** Starts an Engineer on another machine; absent means a placement there is refused. */
  readonly worker?: WorkerClient | undefined;
  /**
   * This machine's slot ledger, shared with the old queue system. An Engineer that starts
   * here takes a slot first; absent means no slot is taken.
   */
  readonly slots?: SlotLedger | undefined;
  /** The load each machine read when this spawn placed: a loaded machine gets no Engineer. */
  readonly loads?: ReadonlyMap<string, MachineLoad> | undefined;
  /** Starts a stopped machine and waits until it answers; absent means none is woken. */
  readonly ensure?: ((alias: string) => Promise<Result<void, string>>) | undefined;
  /** Puts HQ's devd on a running worker; absent means a worker with another devd is not used. */
  readonly sync?: ((alias: string) => Promise<Result<void, string>>) | undefined;
  /**
   * Makes a running worker hold HQ's `teams` and `card_team` of each project. It runs for each
   * worker that answers, also when its devd already matches; an error names the worker, project
   * and key, and refuses the spawn on that worker.
   */
  readonly syncConfig?: ((alias: string) => Promise<Result<void, string>>) | undefined;
  /** HQ's devd version, which a worker must print to take an Engineer. Default: VERSION. */
  readonly version?: string | undefined;
  /** Makes the clone of a slot on a worker when it is missing; an error refuses the start. */
  readonly workerClone?:
    | ((request: {
        readonly machine: string;
        readonly project: string;
        readonly repoKey: string;
        readonly path: string;
      }) => Promise<Result<void, string>>)
    | undefined;
  /**
   * Checks, and repairs, the worker's project setup before an Engineer starts there. An error
   * names the missing part; the start is then not made.
   */
  readonly workerSetup?:
    | ((request: {
        readonly machine: string;
        readonly project: string;
        readonly repoKey: string | undefined;
        readonly repoPath: string | null;
        /** True when another live session on the machine uses the clone at `repoPath`. */
        readonly cloneInUse: boolean;
      }) => Promise<Result<void, string>>)
    | undefined;
};

export type Spawned = { readonly address: string; readonly sessionId: string };

export type SpawnError =
  | { readonly kind: "automatic"; readonly detail: string }
  /** The pre-launch check of the card has not cleared its first start. */
  | { readonly kind: "preflight"; readonly detail: string }
  | { readonly kind: "limit"; readonly refusal: Refusal<SpawnCode> }
  | { readonly kind: "lock"; readonly detail: string }
  | { readonly kind: "worktree"; readonly detail: string }
  | { readonly kind: "setup"; readonly detail: string }
  | { readonly kind: "session"; readonly error: SessionError }
  /** The start on another machine failed, or its outcome is not known. */
  | { readonly kind: "remote"; readonly detail: string }
  /** A store write that must come before the start failed; nothing was started. */
  | { readonly kind: "store"; readonly detail: string }
  /** A secret of the project's `verifier_secrets` could not be read; the detail names the variable. */
  | { readonly kind: "secret"; readonly detail: string }
  /** Another card that adds a store migration is in progress. */
  | { readonly kind: "migration"; readonly card: string; readonly other: string };

export function describeSpawnError(error: SpawnError): string {
  switch (error.kind) {
    case "automatic":
      return `refused automatic-fill: ${error.detail}`;
    case "preflight":
      return `refused: ${error.detail}`;
    case "limit":
      return `refused ${core.formatRefusal(error.refusal)}`;
    case "lock":
      return `another devd spawn is running: ${error.detail}`;
    case "worktree":
      return `could not make the card's worktree: ${error.detail}`;
    case "setup":
      return `the card's worktree setup failed: ${error.detail}`;
    case "session":
      return describeSessionError(error.error);
    case "remote":
      return error.detail;
    case "store":
      return `could not record the start: ${error.detail}`;
    case "secret":
      return `refused ${error.detail}`;
    case "migration":
      return `refused: card ${error.card} adds a store migration while ${error.other} is in progress; nothing was created`;
    default:
      return assertNever(error);
  }
}

const MIGRATION_STARTED = "card.migration-started";

/** The cards other than `card` that have a `card.migration-started` event, oldest first. */
function migrationCards(store: Store, card: string): string[] {
  const seen = new Set<string>();
  for (const e of store.eventsOfKind(MIGRATION_STARTED)) {
    const id = e.data.card;
    if (typeof id === "string" && id !== card) seen.add(id);
  }
  return [...seen];
}

/**
 * The other migration cards that are in progress as far as the store knows: an Engineer row
 * of any status, no landing and no `card.done` event. The tracker is not read here.
 */
export function migrationCandidates(store: Store, card: string): string[] {
  const rows = store.listSessions();
  return migrationCards(store, card).filter(
    (other) =>
      rows.some((r) => r.role === "engineer" && r.card_id === other) &&
      store.getCard(CardId.parse(other))?.merge_time == null &&
      !store.cardEvents(other).some((e) => e.kind === "card.done"),
  );
}

/** The project of the card's newest Engineer row, or null. */
export function newestEngineerProject(store: Store, card: string): string | null {
  return store.newestEngineerSession(card)?.project ?? null;
}

/**
 * Takes the lock every session change holds: spawn, stop, resume and the `devd sessions`
 * refresh, so a check of the limits and the write that follows it are never interleaved.
 */
export async function sessionsLock(
  deps: {
    readonly lockDir: string;
    readonly clock: Clock;
  },
  timeoutMs = SPAWN_LOCK_TIMEOUT_MS,
): Promise<Result<Lock, string>> {
  mkdirSync(deps.lockDir, { recursive: true });
  const lock = await acquireLock(
    join(deps.lockDir, "spawn.lock"),
    { timeoutMs },
    { clock: deps.clock },
  );
  return lock.ok ? lock : err(describeLockError(lock.error));
}

/** The launcher holds this lock across setup, retries, and receipt installation. */
export function remoteStartLock(deps: Pick<SpawnDeps, "lockDir" | "clock">, id: string) {
  mkdirSync(deps.lockDir, { recursive: true });
  return acquireLock(
    join(deps.lockDir, `remote-start-${encodeURIComponent(id)}.lock`),
    { timeoutMs: 0 },
    { clock: deps.clock },
  );
}

/**
 * Takes the lock of one card. An outcome of the card holds it over its store write, and a
 * resume of an Engineer of the card holds it from its read of the row until the resume is
 * written, so an outcome never lands inside a restart. A resume takes it after the sessions
 * lock, and an outcome takes no other lock, so the order has no cycle.
 */
export async function cardLock(
  deps: {
    readonly lockDir: string;
    readonly clock: Clock;
  },
  card: string,
  timeoutMs: number,
): Promise<Result<Lock, string>> {
  mkdirSync(deps.lockDir, { recursive: true });
  const lock = await acquireLock(
    join(deps.lockDir, `card-${encodeURIComponent(card)}.lock`),
    { timeoutMs },
    { clock: deps.clock },
  );
  return lock.ok ? lock : err(describeLockError(lock.error));
}

/** Every reason a spawn refuses on a limit, as a stable code. */
export type SpawnCode =
  | "em-running"
  | "operator-running"
  | "tl-running"
  | "planner-running"
  | "retro-running"
  | "engineer-running"
  | "hq-full"
  | "no-free-machine"
  | "no-fit"
  | "no-worker-client"
  | "machine-stopping"
  | "box-full";

const RUNNING_NEXT =
  "run devd sessions to find the running session; use it, or run devd stop <session> and spawn again";

/** What is valid and what to run next, for each code. */
const SPAWN_REFUSALS: Readonly<Record<SpawnCode, RefusalEntry>> = {
  "em-running": {
    cause: "spawn.em-running",
    remedy: NONE,
    valid: "at most one running EM",
    next: RUNNING_NEXT,
  },
  "operator-running": {
    cause: "spawn.operator-running",
    remedy: NONE,
    valid: "at most one running operator",
    next: RUNNING_NEXT,
  },
  "tl-running": {
    cause: "spawn.tl-running",
    remedy: NONE,
    valid: "one running TL per project",
    next: RUNNING_NEXT,
  },
  "planner-running": {
    cause: "spawn.planner-running",
    remedy: NONE,
    valid: "one running Planner per project and topic",
    next: RUNNING_NEXT,
  },
  "retro-running": {
    cause: "spawn.retro-running",
    remedy: NONE,
    valid: "one running retro per period",
    next: RUNNING_NEXT,
  },
  "engineer-running": {
    cause: "spawn.engineer-running",
    remedy: NONE,
    valid: "one running Engineer per card",
    next: RUNNING_NEXT,
  },
  "hq-full": {
    cause: "spawn.hq-full",
    remedy: NONE,
    valid: "a free Engineer slot on hq",
    next: "wait for an Engineer to end, run devd stop <session> on an idle one, or list machines in the config",
  },
  "no-free-machine": {
    cause: "spawn.no-free-machine",
    remedy: NONE,
    valid: "a reachable machine with a free slot for the project",
    next: "wait for a slot, run devd stop <session> on an idle Engineer, or fix the unreachable machines named in the detail",
  },
  "no-fit": {
    cause: "spawn.no-fit",
    remedy: NONE,
    valid:
      "a machine that reaches every host the card's criteria name and has every machine need it names",
    next: "install the need on a machine, name a machine that has it, or change the card; the card waits",
  },
  "no-worker-client": {
    cause: "spawn.no-worker-client",
    remedy: NONE,
    valid: "a placement on hq",
    next: "free a slot on hq with devd stop <session>, then run devd spawn again",
  },
  "box-full": {
    cause: "spawn.box-full",
    remedy: NONE,
    valid: "a free slot in the machine's box ledger, shared with the old queue system",
    next: "wait for a child on this machine to end, or change machines.<name>.slots in the HQ config (a worker takes that number)",
  },
  "machine-stopping": {
    cause: "spawn.machine-stopping",
    remedy: NONE,
    valid: "a machine that is not being stopped",
    next: "run devd spawn again in a minute; the machine starts again when a spawn needs it",
  },
};

const spawnRefusal = (code: SpawnCode, detail: string): Refusal<SpawnCode> =>
  core.refusal(SPAWN_REFUSALS, code, detail, {});

/** A Tester session that ended its turn and waits at its prompt. */
const isIdleTester = (r: SessionRow): boolean =>
  r.tester === true && r.status === "running" && r.idle_since !== null;

/** The stop reason of a finished Tester that the Engineer spawn of its card replaces. */
export const TESTER_REPLACED = "Tester finished; the Engineer starts";

/** The finished Testers that a plain Engineer spawn of the target's card replaces. */
function idleTesters(target: SessionTarget, running: readonly SessionRow[]): SessionRow[] {
  if (target.role !== "engineer" || target.tester === true) return [];
  return running.filter(
    (r) => r.role === "engineer" && r.card_id === target.card && isIdleTester(r),
  );
}

/** Why the limits in code refuse this session, or null when it may start. */
export function refusal(
  target: SessionTarget,
  running: readonly SessionRow[],
): Refusal<SpawnCode> | null {
  switch (target.role) {
    case "em":
      return running.some((r) => r.role === "em")
        ? spawnRefusal("em-running", "an EM already runs (em)")
        : null;
    case "operator":
      return running.some((r) => r.role === "operator")
        ? spawnRefusal("operator-running", "an operator already runs (ops)")
        : null;
    case "tl":
      return running.some((r) => r.role === "tl" && r.project === target.project)
        ? spawnRefusal(
            "tl-running",
            `a TL already runs for project ${target.project} (${sessionName(target)})`,
          )
        : null;
    case "planner":
      return running.some(
        (r) =>
          r.role === "planner" && r.project === target.project && r.name === sessionName(target),
      )
        ? spawnRefusal(
            "planner-running",
            `a Planner already runs for this topic in project ${target.project} (${sessionName(target)})`,
          )
        : null;
    case "retro":
      return running.some((r) => r.role === "retro" && r.name === sessionName(target))
        ? spawnRefusal("retro-running", `a retro already runs for ${target.period}`)
        : null;
    case "engineer": {
      // The limit counts builder sessions; a verifier is counted only against another verifier.
      const live = running.filter(
        (r) =>
          r.role === "engineer" &&
          r.card_id === target.card &&
          (r.verifier === true) === (target.verifier === true),
      );
      // A plain Engineer spawn replaces a Tester that finished its turn.
      if (live.length > 0 && !(target.tester !== true && live.every(isIdleTester)))
        return spawnRefusal(
          "engineer-running",
          `an Engineer already runs for card ${target.card} (${sessionName(target)})`,
        );
      return null;
    }
    default:
      return assertNever(target);
  }
}

/**
 * The machine and clone this Engineer takes now, or why no machine does. A machine other
 * than HQ needs a worker client to start the session there.
 */
/** The machines that hold a worktree row of the Engineer's card: its branch and local state. */
function homeOf(req: Partial<Pick<SpawnRequest, "target">>, store: Store): ReadonlySet<string> {
  if (req.target?.role !== "engineer" || req.target.verifier === true) return new Set();
  const card = req.target.card;
  return new Set(
    store
      .listWorktrees()
      .filter((w) => w.card_id === card)
      .map((w) => w.machine),
  );
}

/** What the Engineer's card asks of its machine, from the saved card text; none for other roles. */
function fitOfRequest(
  req: Partial<Pick<SpawnRequest, "target" | "machine">>,
  store: Store,
): CardFit | undefined {
  if (req.target?.role !== "engineer") return undefined;
  const fit = fitOf(
    store.latestCardText(req.target.card)?.description ?? "",
    cardRecords(store, req.target.card),
    store,
  );
  // A machine named in the request is a decision, or the card's own host: its hosts are not judged.
  return req.machine === undefined ? fit : { ...fit, hosts: [] };
}

/**
 * True for a verifier request that names `hq`: the tick placed it there, whatever `engineers`
 * says. On a standalone install a verifier that names no machine is local too.
 */
function verifierOnHq(
  req: Pick<SpawnRequest, "machine"> & Partial<Pick<SpawnRequest, "verifier">>,
  standalone: StandaloneLimits | undefined,
): boolean {
  return (
    req.verifier === true &&
    (req.machine === HQ || (standalone !== undefined && req.machine === undefined))
  );
}

/**
 * The machines held out of placement by a failed clone setup of the project. A machine named in
 * the request is never held: its setup runs again and can clear the hold.
 */
function heldForClone(
  req: Pick<SpawnRequest, "machine" | "repoKey" | "project">,
  deps: Pick<SpawnDeps, "store"> & Partial<Pick<SpawnDeps, "clock">>,
): ReadonlyMap<string, string> | undefined {
  return req.machine === undefined
    ? cloneFailuresOf(
        deps.store,
        req.repoKey ?? req.project ?? "",
        (deps.clock ?? systemClock).now(),
      )
    : undefined;
}

export function placementOf(
  req: Pick<SpawnRequest, "project" | "noHq" | "repoKey" | "machine" | "cloneRoot" | "repos"> &
    Partial<Pick<SpawnRequest, "target" | "verifier">>,
  deps: Pick<SpawnDeps, "store" | "machines" | "worker" | "maxEngineers" | "loads" | "standalone"> &
    Partial<Pick<SpawnDeps, "clock">>,
  reachable: ReadonlySet<string>,
): Result<Placement, Refusal<SpawnCode>> {
  const placed = placeEngineer({
    machines: withEveryClone(selectedMachines(req, deps.machines), req.repos),
    project: req.repoKey ?? req.project ?? "",
    running: deps.store.runningSessions(),
    reachable,
    excludeHq: req.noHq === true,
    maxEngineers: deps.maxEngineers,
    home: homeOf(req, deps.store),
    fit: fitOfRequest(req, deps.store),
    diskFull: diskFullOf(deps.store, deps.machines),
    unhealthy: unhealthyOf(deps.store, deps.machines),
    verifierOnHq: verifierOnHq(req, deps.standalone),
    standaloneSlots: deps.standalone?.slots,
    loads: deps.loads,
    cloneFailures: heldForClone(req, deps),
  });
  if (!placed.ok)
    return err(
      spawnRefusal(
        placed.error.startsWith(NO_FIT)
          ? "no-fit"
          : deps.machines === undefined
            ? "hq-full"
            : "no-free-machine",
        placed.error,
      ),
    );
  if (placed.value.machine !== HQ && deps.worker === undefined)
    return err(
      spawnRefusal(
        "no-worker-client",
        `placed on ${placed.value.machine}, but no worker client is set`,
      ),
    );
  return placed;
}

/** The machines that have a clone of every repo of the card; HQ uses the config's own paths. */
function withEveryClone(
  machines: Config["machines"],
  repos: SpawnRequest["repos"],
): Config["machines"] {
  if (machines === undefined || repos === undefined || repos.length < 2) return machines;
  return Object.fromEntries(
    Object.entries(machines).filter(
      ([alias, m]) => alias === HQ || repos.every((r) => slotClones(m, r.key).length > 0),
    ),
  );
}

function selectedMachines(
  req: Pick<SpawnRequest, "machine" | "cloneRoot" | "repoKey" | "project">,
  machines: Config["machines"],
): Config["machines"] {
  if (req.machine === undefined) return machines;
  if (req.machine === HQ && machines === undefined) return undefined;
  const machine = machines === undefined ? undefined : namedMachine(req.machine, machines);
  if (machine === undefined) return {};
  const repos =
    req.cloneRoot === undefined
      ? machine.repos
      : // The named clone stands for every slot: no other clone is made for it.
        {
          ...machine.repos,
          [req.repoKey ?? req.project ?? ""]: Array.from(
            { length: machine.slots },
            () => req.cloneRoot ?? "",
          ),
        };
  return { [req.machine]: { ...machine, ...(repos === undefined ? {} : { repos }) } };
}

/**
 * Why the machine a new Engineer is named for cannot take it, or null. Only a spawn with
 * `machine` and no existing worktree is checked, on the full config, so placement never
 * falls back to another machine. HQ uses the config's own paths, so it needs no clone entry.
 */
export function namedMachineFault(
  req: Pick<
    SpawnRequest,
    "machine" | "existingWorktree" | "noHq" | "repoKey" | "project" | "repos"
  >,
  machines: Config["machines"],
  verifier = false,
): string | null {
  return namedMachineRefusal(req, machines, verifier)?.detail ?? null;
}

type NamedRefusal = { readonly code: "no-fit" | "no-free-machine"; readonly detail: string };

/** The config entry of a named machine; HQ always exists, with defaults when unlisted. */
function namedMachine(alias: string, machines: NonNullable<Config["machines"]>) {
  return machines[alias] ?? (alias === HQ ? { slots: 1 } : undefined);
}

/**
 * The refusal of a named machine that cannot take the Engineer. A configured machine that
 * takes no Engineers, or has no clone of the repository, can never take this card as the
 * config stands: `no-fit`. The other faults wait on the config or the flags: `no-free-machine`.
 */
function namedMachineRefusal(
  req: Pick<
    SpawnRequest,
    "machine" | "existingWorktree" | "noHq" | "repoKey" | "project" | "repos"
  >,
  machines: Config["machines"],
  verifier = false,
): NamedRefusal | null {
  const alias = req.machine;
  if (alias === undefined || req.existingWorktree !== undefined) return null;
  const wait = (detail: string): NamedRefusal => ({ code: "no-free-machine", detail });
  const misfit = (detail: string): NamedRefusal => ({ code: "no-fit", detail });
  if (alias === HQ && req.noHq === true) return wait(`${alias}: --no-hq excludes it`);
  if (machines === undefined)
    return alias === HQ ? null : wait(`${alias}: no machines in the config`);
  // HQ is always a machine: a missing `machines.hq` entry only means the defaults apply.
  const machine = namedMachine(alias, machines);
  if (machine === undefined) return wait(`${alias}: not a machine in the config`);
  // A verifier is not an Engineer placement, so HQ may run it when HQ takes no Engineers.
  if (!(alias === HQ && verifier) && !takesEngineers(alias, machine, machines))
    return misfit(`${alias}: takes no Engineers`);
  if (alias === HQ) return null;
  const keys = [req.repoKey ?? req.project ?? "", ...(req.repos ?? []).map((r) => r.key)];
  const missing = keys.find((k) => slotClones(machine, k).length === 0);
  return missing === undefined ? null : misfit(`${alias}: no clone of repository ${missing}`);
}

function existingGit(machine: string, deps: SpawnDeps): GitRunner {
  if (machine === HQ) return gitRunner({ clock: deps.clock, logger: deps.logger, env: {} });
  return async (req) => {
    if (deps.transport === undefined) return err(`no transport to ${machine}`);
    const result = await deps.transport.exec(machine, ["git", "-C", req.cwd, ...req.args], {
      timeoutMs: req.timeoutMs,
    });
    return result.ok
      ? ok(result.value)
      : err(`cannot inspect worktree on ${machine}: ${result.error.kind}`);
  };
}

function retainedRespawn(req: SpawnRequest, deps: SpawnDeps): Result<SpawnRequest, SpawnError> {
  const { store } = deps;
  const { target } = req;
  if (target.role !== "engineer") return ok(req);
  // A verifier has its own checkout of the landed commit and never uses the card's worktree.
  if (target.verifier === true) return ok(req);
  const { card } = target;
  const retained = store
    .listWorktrees()
    .find((row) => row.card_id === card && row.retained === true);
  if (retained === undefined) return ok(req);
  return err({
    kind: "worktree",
    detail: `card ${retained.card_id} uses retained worktree ${retained.machine}:${retained.path}; resume it or relaunch with --machine and --worktree`,
  });
}

async function prepareExisting(
  req: SpawnRequest,
  deps: SpawnDeps,
): Promise<Result<SpawnRequest, SpawnError>> {
  if (req.existingWorktree === undefined) return retainedRespawn(req, deps);
  if (req.target.role !== "engineer")
    return err({ kind: "worktree", detail: "only an Engineer can use an existing worktree" });
  const machine = req.machine ?? HQ;
  const roots =
    machine === HQ
      ? [req.repo ?? req.cwd]
      : (deps.machines?.[machine]?.repos?.[req.repoKey ?? req.project ?? ""] ?? []);
  let why = `${machine} has no configured clone for the selected repository`;
  for (const root of roots) {
    const found = await inspectExistingWorktree(
      root,
      req.existingWorktree,
      existingGit(machine, deps),
    );
    if (!found.ok) {
      why = found.error;
      continue;
    }
    if (
      deps.store
        .liveSessions()
        .some((row) => row.machine === machine && row.cwd === found.value.path)
    )
      return err({ kind: "worktree", detail: `a live session already owns ${found.value.path}` });
    const recorded = deps.store.getWorktree(req.target.card, machine);
    if (recorded !== null && recorded.path !== found.value.path)
      return err({
        kind: "worktree",
        detail: "this card already has a different recorded worktree on the selected machine",
      });
    return ok({ ...req, cloneRoot: root });
  }
  return err({ kind: "worktree", detail: why });
}

/** The machines that answer, for an Engineer when the config lists machines. */
async function probeMachines(req: SpawnRequest, deps: SpawnDeps): Promise<Probed> {
  if (req.target.role !== "engineer" || deps.machines === undefined || deps.transport === undefined)
    return { reachable: new Set(), stale: new Map() };
  return reachableMachines(
    deps.transport,
    selectedMachines(req, deps.machines) ?? {},
    deps.version ?? VERSION,
    deps.clock,
  );
}

/**
 * Runs the checks of the machine needs the Engineer's card names, on each reachable machine that
 * does not yet have them, and stores what they find. Placement reads these results, so a card
 * never waits for another card to start on a machine first. A machine that cannot be asked keeps
 * its stored result; the placement then refuses it.
 */
async function refreshChecks(
  req: SpawnRequest,
  deps: SpawnDeps,
  reachable: ReadonlySet<string>,
  intents: SpawnIntents,
): Promise<void> {
  if (req.target.role !== "engineer") return;
  const { store } = deps;
  const named = fitOfRequest(req, store)?.needs ?? [];
  for (const alias of reachable) {
    const machine = deps.machines?.[alias];
    if (machine === undefined || !takesEngineers(alias, machine, deps.machines)) continue;
    const have = store.machineChecks().filter((c) => c.machine === alias && c.has);
    const specs = machineNeedSpecs(store, alias).filter(
      (n) => named.some((m) => m.name === n.name) && !have.some((c) => c.name === n.name),
    );
    if (specs.length === 0) continue;
    try {
      const found = await runChecks(req, deps, alias, specs, intents);
      if (found !== null) recordMachineChecks(store, alias, found);
    } catch {
      // The checks could not run: the stored result stands, and placement refuses the machine.
    }
  }
}

/** Runs the checks on `alias`: here for HQ, through the worker for another machine; null if not run. */
async function runChecks(
  req: SpawnRequest,
  deps: SpawnDeps,
  alias: string,
  specs: Parameters<typeof runMachineNeeds>[0],
  intents: SpawnIntents,
): Promise<readonly MachineCheckResult[] | null> {
  if (alias === HQ) return runMachineNeeds(specs, shellRunner(req.cwd, deps));
  if (deps.worker?.needsCheck === undefined || !intents.hold(alias)) return null;
  const res = await deps.worker.needsCheck(alias, { machine_needs: [...specs] });
  return res.ok && res.value.result === "ok" ? res.value.machine_checks : null;
}

/** How long a worker has to answer the `live` call that carries its load. */
const LOAD_TIMEOUT_MS = 5000;

/** How long a worker has to print its home directory. */
const HOME_TIMEOUT_MS = 5000;

/**
 * The load of each reachable listed machine, read now: `hq` from this host, a worker from its
 * `live` reply. A machine whose read fails has no entry, so it counts as not loaded.
 */
async function readLoads(
  deps: SpawnDeps,
  reachable: ReadonlySet<string>,
): Promise<ReadonlyMap<string, MachineLoad>> {
  const loads = new Map<string, MachineLoad>();
  const { machines, worker } = deps;
  if (machines === undefined) return loads;
  await Promise.all(
    Object.keys(machines)
      .filter((alias) => reachable.has(alias))
      .map(async (alias) => {
        try {
          if (alias === HQ) {
            loads.set(alias, hostLoad.read());
            return;
          }
          const res = await worker?.live(alias, LOAD_TIMEOUT_MS);
          if (res?.ok && res.value.result === "ok")
            loads.set(alias, { load1: res.value.load1, cores: res.value.cores });
        } catch {
          // A failed read counts as not loaded.
        }
      }),
  );
  return loads;
}

/**
 * The home directory of each reachable worker, read through the transport, so that the clone
 * paths of its slots lie in the real home. A failed read leaves the machine without an entry.
 */
async function withHomes(
  req: SpawnRequest,
  deps: SpawnDeps,
  reachable: ReadonlySet<string>,
): Promise<SpawnDeps> {
  const { machines, transport } = deps;
  if (req.target.role !== "engineer" || machines === undefined || transport === undefined)
    return deps;
  // The repos asked for, and those of the Engineers that hold slots: both name slot clones.
  const keys = [
    req.repoKey ?? req.project ?? "",
    ...(req.repos ?? []).map((r) => r.key),
    ...deps.store.liveSessions().map((r) => r.repo_key ?? r.project ?? ""),
  ];
  const entries = await Promise.all(
    Object.entries(machines)
      // Only a machine that may need a clone made for a slot: its listed clones do not cover it.
      .filter(
        ([alias, m]) =>
          alias !== HQ &&
          reachable.has(alias) &&
          m.ssh !== undefined &&
          keys.some((k) => (m.repos?.[k]?.length ?? 0) < m.slots),
      )
      .map(async ([alias, m]): Promise<[string, SlotMachine]> => {
        try {
          const res = await transport.exec(alias, ["sh", "-c", 'printf "%s" "$HOME"'], {
            timeoutMs: HOME_TIMEOUT_MS,
          });
          const home = res.ok && res.value.exitCode === 0 ? res.value.stdout.trim() : "";
          return [alias, home.startsWith("/") ? { ...m, home } : m];
        } catch {
          return [alias, m];
        }
      }),
  );
  return { ...deps, machines: { ...machines, ...Object.fromEntries(entries) } };
}

/** The deps with the load of each reachable machine, for an Engineer. */
async function withLoads(
  req: SpawnRequest,
  deps: SpawnDeps,
  reachable: ReadonlySet<string>,
): Promise<SpawnDeps> {
  return req.target.role === "engineer"
    ? { ...deps, loads: await readLoads(deps, reachable) }
    : deps;
}

/** A probe, with why each worker that still differs could not be synced. */
type Probe = Probed & { readonly syncFailed: ReadonlyMap<string, string> };

/** Syncs one worker the spawn holds: null when it now has HQ's devd, else why not. */
async function syncHeld(
  sync: NonNullable<SpawnDeps["sync"]>,
  alias: string,
  intents: Pick<SpawnIntents, "hold">,
): Promise<string | null> {
  if (!intents.hold(alias)) return `machine ${alias} is being stopped`;
  try {
    const res = await sync(alias);
    return res.ok ? null : res.error;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** Copies HQ's project keys to one worker the spawn holds: null when done, else why not. */
async function syncConfigHeld(
  syncConfig: NonNullable<SpawnDeps["syncConfig"]>,
  alias: string,
  intents: Pick<SpawnIntents, "hold">,
): Promise<string | null> {
  if (!intents.hold(alias)) return `machine ${alias} is being stopped`;
  try {
    const res = await syncConfig(alias);
    return res.ok ? null : res.error;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/**
 * Puts HQ's devd on each running worker that has another devd, one at a time; a synced
 * worker is then reachable. The spawn holds the worker meanwhile, so no sweep stops it.
 */
export async function syncStale(
  deps: Pick<SpawnDeps, "sync" | "syncConfig" | "store">,
  probed: Probed,
  intents: Pick<SpawnIntents, "hold">,
): Promise<Probe> {
  const { sync, syncConfig } = deps;
  const syncFailed = new Map<string, string>();
  const reachable = new Set(probed.reachable);
  const stale = new Map(probed.stale);
  // A worker with HQ's devd already needs no install, but its config may still have drifted.
  for (const alias of probed.reachable) {
    if (alias === HQ || syncConfig === undefined) continue;
    const why = await syncConfigHeld(syncConfig, alias, intents);
    if (why !== null) {
      reachable.delete(alias);
      syncFailed.set(alias, why);
    }
  }
  if (sync === undefined) return { reachable, stale, syncFailed };
  for (const alias of probed.stale.keys()) {
    const why = await syncHeld(sync, alias, intents);
    if (why === null) {
      stale.delete(alias);
      reachable.add(alias);
      // The worker has HQ's devd now: an `old-version` incident of the health state ends here.
      if (healthOf(deps.store, alias).reason === "old-version")
        endIncident(deps.store, alias, "a spawn synced it");
    } else syncFailed.set(alias, why);
  }
  return { reachable, stale, syncFailed };
}

/** Adds the workers that still differ to a `no-free-machine` refusal, with why the sync failed. */
export function namingStale(
  error: SpawnError,
  probed: Probe,
  deps: Pick<SpawnDeps, "machines" | "version">,
): SpawnError {
  if (error.kind !== "limit" || error.refusal.code !== "no-free-machine") return error;
  const version = deps.version ?? VERSION;
  const notes = Object.keys(deps.machines ?? {})
    .filter((alias) => probed.stale.has(alias))
    .map((alias) => {
      const why = probed.syncFailed.get(alias);
      return `; devd differs on ${alias} (${probed.stale.get(alias)}, HQ ${version})${why === undefined ? "" : `: ${why}`}`;
    });
  const config = [...probed.syncFailed]
    .filter(([alias]) => !probed.stale.has(alias))
    .map(([, why]) => `; ${why}`);
  const all = [...notes, ...config];
  return all.length === 0
    ? error
    : {
        kind: "limit",
        refusal: { ...error.refusal, detail: error.refusal.detail + all.join("") },
      };
}

/**
 * Starts a stopped machine when no running one has room for this Engineer, before the lock
 * is taken because a start can take minutes. The machine counts as reachable once it is up.
 * A start that fails refuses the spawn; any other placement error is left to the locked step.
 */
async function wakeMachine(
  req: SpawnRequest,
  deps: SpawnDeps,
  reachable: ReadonlySet<string>,
  intents: SpawnIntents,
): Promise<Result<ReadonlySet<string>, Refusal<SpawnCode>>> {
  const { ensure, machines, store } = deps;
  if (req.existingWorktree !== undefined) return ok(reachable);
  if (req.target.role !== "engineer" || ensure === undefined || machines === undefined)
    return ok(reachable);
  let failed = false;
  const placed = await placeEngineerStarting({
    // A named machine is the only candidate, so a wake never starts another one.
    machines:
      req.machine === undefined
        ? machines
        : (withEveryClone(selectedMachines(req, machines), req.repos) ?? {}),
    project: req.repoKey ?? req.project ?? "",
    running: store.runningSessions(),
    reachable,
    excludeHq: req.noHq === true,
    maxEngineers: deps.maxEngineers,
    home: homeOf(req, store),
    fit: fitOfRequest(req, store),
    diskFull: diskFullOf(deps.store, deps.machines),
    unhealthy: unhealthyOf(deps.store, deps.machines),
    verifierOnHq: verifierOnHq(req, deps.standalone),
    standaloneSlots: deps.standalone?.slots,
    loads: deps.loads,
    cloneFailures: heldForClone(req, deps),
    power: (alias) => store.getMachinePower(alias),
    ensure: async (alias) => {
      // The start can take minutes: no sweep may stop this machine meanwhile.
      if (!intents.hold(alias)) {
        failed = true;
        return err(`machine ${alias} is being stopped`);
      }
      const res = await ensure(alias);
      if (!res.ok) failed = true;
      return res;
    },
  });
  if (failed && !placed.ok) return err(spawnRefusal("no-free-machine", placed.error));
  if (placed.ok && placed.value.machine !== HQ) intents.hold(placed.value.machine);
  if (placed.ok && !reachable.has(placed.value.machine))
    return ok(new Set([...reachable, placed.value.machine]));
  return ok(reachable);
}

/** How long a spawn's claim on a machine lasts when the spawn ends without removing it. */
const SPAWN_INTENT_MS = 15 * 60_000;

/**
 * The machines a spawn has chosen before it writes its row. The idle check of a machine
 * counts each as a spawn in flight, so a sweep never stops a machine a spawn is about to
 * use. `release` removes them all; the spawn calls it once its row is written or it gave up.
 */
class SpawnIntents {
  readonly #store: Pick<Store, "addSpawnIntent" | "removeSpawnIntent">;
  readonly #spawn: string;
  #held = new Map<string, string>();

  constructor(store: Pick<Store, "addSpawnIntent" | "removeSpawnIntent">, spawn: string) {
    this.#store = store;
    this.#spawn = spawn;
  }

  /** False when the machine is recorded `stopping`, so no spawn may choose it. */
  hold(machine: string): boolean {
    if (this.#held.has(machine)) return true;
    const id = `${this.#spawn}:${machine}`;
    if (!this.#store.addSpawnIntent(id, machine, SPAWN_INTENT_MS)) return false;
    this.#held.set(machine, id);
    return true;
  }

  /**
   * Renews every held claim each third of its lifetime until the returned function is
   * called, so a claim does not lapse while a long sync or placement still runs.
   */
  keepAlive(clock: Clock): Cancel {
    let cancel: Cancel = () => {};
    const arm = () => {
      cancel = clock.timer(SPAWN_INTENT_MS / 3, () => {
        for (const [machine, id] of this.#held)
          this.#store.addSpawnIntent(id, machine, SPAWN_INTENT_MS);
        arm();
      });
    };
    arm();
    return () => cancel();
  }

  release(): void {
    for (const id of this.#held.values()) this.#store.removeSpawnIntent(id);
    this.#held.clear();
  }
}

/** A reserved row for a start on another machine, which `spawnSession` makes after the lock. */
/** A reserved local start the caller runs after it releases the sessions lock. */
type PendingLocal = { readonly local: () => Promise<Result<Spawned, SpawnError>> };

type PendingRemote = {
  readonly pending: {
    readonly id: string;
    readonly alias: string;
    readonly repoPath: string;
    readonly target: Extract<SessionTarget, { role: "engineer" }>;
  };
};

/** Reserves the slot and clone on another machine with a row, in the lock hold that checked them. */
function reserveRemote(
  req: SpawnRequest,
  deps: SpawnDeps,
  target: Extract<SessionTarget, { role: "engineer" }>,
  placed: Placement,
  beforeReserve?: () => string | null,
): Result<PendingRemote, SpawnError> {
  const refused = beforeReserve?.();
  if (refused != null) return err({ kind: "automatic", detail: refused });
  const id = req.sessionId ?? crypto.randomUUID();
  const repoPath = placed.repoPath ?? "";
  const written = writeReservation(req, deps, id, {
    session_id: id,
    name: sessionName(target),
    role: "engineer",
    ...(req.repoKey === undefined ? {} : { repo_key: req.repoKey }),
    ...(req.repoKey === undefined && req.existingWorktree === undefined
      ? {}
      : { clone_root: repoPath }),
    card_id: target.card,
    ...choiceFields(target),
    project: req.project ?? null,
    machine: placed.machine,
    runtime: REMOTE_RUNTIME,
    handle: PENDING_HANDLE,
    cwd: repoPath,
    status: "running",
    started_at: deps.clock.now(),
    ...(req.by === undefined ? {} : { by: req.by }),
  });
  if (!written.ok) return written;
  return ok({ pending: { id, alias: placed.machine, repoPath, target } });
}

type Reservation = Parameters<Store["insertSession"]>[0];

/**
 * Writes a reserved Engineer row. A card that adds a store migration gets its
 * `card.migration-started` event in the same transaction, so the event never exists
 * without the row, and the row never exists without the event.
 */
function writeReservation(
  req: SpawnRequest,
  deps: SpawnDeps,
  id: string,
  row: Reservation,
): Result<void, SpawnError> {
  const { store } = deps;
  try {
    store.atomically(() => {
      store.insertSession(row);
      if (req.localSupervision === true && row.role === "engineer" && row.machine === HQ)
        store.appendEvent(LOCAL_SUPERVISION, {
          session: id,
          card: row.card_id,
          project: row.project,
        });
      if (req.migration !== undefined && row.card_id !== null) {
        store.appendEvent(MIGRATION_STARTED, { card: row.card_id, project: req.project ?? null });
      }
    });
  } catch (e) {
    return err({
      kind: "store",
      detail: `${e instanceof Error ? e.message : String(e)} (session ${id})`,
    });
  }
  return ok(undefined);
}

/** Removes a reserved local row that the start never filled in. */
function dropLocalReservation(store: Store, id: string): void {
  if (store.getSession(id)?.handle === PENDING_HANDLE) store.deleteSession(id);
}

/** The limits that refuse this session, or the machine an Engineer starts on. */
function limitCheck(
  req: SpawnRequest,
  deps: SpawnDeps,
  reachable: ReadonlySet<string>,
): Result<Placement | null, Refusal<SpawnCode>> {
  // An unreachable row still owns its name, so it refuses a second session like a running one.
  const refused = refusal(req.target, deps.store.liveSessions());
  if (refused !== null) return err(refused);
  if (req.target.role !== "engineer") return ok(null);
  const busy = standaloneVerifierRefusal(req, deps);
  if (busy !== null) return err(spawnRefusal("hq-full", busy));
  if (req.placedBy === "hq") return placedByHq(req, deps);
  return placeAwayFromStopping(req, deps, reachable);
}

/**
 * The refusal text when a verifier would start on a standalone install while as many verifiers
 * as `hq_verifier_slots` allows already run, else null. The ledger has room only a verifier may
 * use, so this count is what holds a second verifier out.
 */
export function standaloneVerifierRefusal(
  req: Pick<SpawnRequest, "machine"> & Partial<Pick<SpawnRequest, "verifier">>,
  deps: Pick<SpawnDeps, "store" | "standalone">,
): string | null {
  if (deps.standalone === undefined || !verifierOnHq(req, deps.standalone)) return null;
  const busy = deps.store
    .runningSessions()
    .filter((r) => r.verifier === true && r.machine === HQ && r.status !== "gone").length;
  return busy >= deps.standalone.verifiers
    ? `${busy} of ${deps.standalone.verifiers} verifier slots are in use`
    : null;
}

/**
 * An Engineer HQ already placed starts here. With no machines listed, HQ's placement is the
 * slot limit; a listed `hq` machine still limits it to its own slots.
 */
function placedByHq(req: SpawnRequest, deps: SpawnDeps): Result<Placement, Refusal<SpawnCode>> {
  const here = deps.machines?.[HQ];
  const placed = placeEngineer({
    machines: here === undefined ? undefined : { [HQ]: { ...here, engineers: true } },
    project: req.repoKey ?? req.project ?? "",
    running: deps.store.runningSessions(),
    reachable: new Set([HQ]),
    // The cap on the HQ rows is the one HQ placement already applied.
    skipHqCap: true,
    standaloneSlots: deps.standalone?.slots,
  });
  return placed.ok ? placed : err(spawnRefusal("no-free-machine", placed.error));
}

/**
 * Places an Engineer on a machine that is not recorded `stopping`. When only such a machine
 * fits, the spawn is refused with a retry hint, not told that no machine is free.
 */
function placeAwayFromStopping(
  req: SpawnRequest,
  deps: SpawnDeps,
  reachable: ReadonlySet<string>,
): Result<Placement, Refusal<SpawnCode>> {
  const stopping = [...reachable].filter(
    (alias) => deps.store.getMachinePower(alias)?.state === "stopping",
  );
  const placed = placementOf(
    req,
    deps,
    new Set([...reachable].filter((a) => !stopping.includes(a))),
  );
  if (placed.ok || stopping.length === 0) return placed;
  const forced = placementOf(req, deps, reachable);
  return forced.ok && stopping.includes(forced.value.machine)
    ? err(
        spawnRefusal(
          "machine-stopping",
          `machine ${forced.value.machine} is being stopped; try again in a minute`,
        ),
      )
    : placed;
}

function isVerifier(target: SessionTarget): boolean {
  return target.role === "engineer" && target.verifier === true;
}

/** The landed commit of each repo: one entry for each repo of a landing of several, else the one commit. */
function landedCommits(landing: NewestLanding | null): LandedCommit[] {
  const repos = landing?.repos ?? [];
  return repos.length > 1
    ? repos.map((r) => ({ repo: r.repo_key, commit: r.commit_sha }))
    : landing?.commit != null
      ? [{ repo: null, commit: landing.commit }]
      : [];
}

/**
 * The checkouts a verifier needs. Without a landing row, the commit of the merged landing
 * the tick verifies names the one checkout, and the first 12 characters of it the suffix.
 */
function checkoutOf(
  landing: NewestLanding | null,
  store: Store,
  card: string,
): VerifierCheckout | null {
  const landed = landedCommits(landing).map((l) => ({ repo_key: l.repo, commit: l.commit }));
  if (landing !== null && landed.length > 0) return { suffix: String(landing.seq), landed };
  const merged = store.mergedLandings().find((m) => m.card_id === card);
  return merged === undefined
    ? null
    : {
        suffix: merged.commit_sha.slice(0, 12),
        landed: [{ repo_key: null, commit: merged.commit_sha }],
      };
}

/** The checkout of the open rehearsal request of the card: its branch commits, fetched from the rehearsal ref. */
function rehearsalCheckout(store: Store, card: string): VerifierCheckout | null {
  const request = newestRequest(store, card);
  if (request === null || resultOf(store, card, request.id) !== null) return null;
  return {
    suffix: `rehearsal-${request.id}`,
    landed: request.commits.map((c) => ({ repo_key: c.repo, commit: c.commit })),
    rehearsal: true,
    ref: rehearsalRef(card),
  };
}

/** The request of `verifierRequest` with the deps that only list the machines that can run it. */
function placeable(
  req: SpawnRequest,
  deps: SpawnDeps,
  landing: NewestLanding | null,
): Result<{ req: SpawnRequest; deps: SpawnDeps }, SpawnError> {
  const prepared = verifierRequest(req, deps, landing);
  if (!prepared.ok) return prepared;
  const capable = runnerPlacement(prepared.value, deps);
  return capable.ok ? ok({ req: prepared.value, deps: capable.value }) : capable;
}

/** The request with its card host, and for a verifier its checkouts and first message. */
function verifierRequest(
  req: SpawnRequest,
  deps: SpawnDeps,
  landing: NewestLanding | null,
): Result<SpawnRequest, SpawnError> {
  const checked = withVerifierCheckout(req, deps.store, landing);
  if (!checked.ok) return checked;
  const hosted = withCardHost(checked.value, deps.store, deps.machines);
  return ok(withVerifierMessage(hosted, deps.store, landing));
}

/** The request of a verifier with the checkouts its landing needs; any other request is unchanged. */
function withVerifierCheckout(
  req: SpawnRequest,
  store: Store,
  landing: NewestLanding | null,
): Result<SpawnRequest, SpawnError> {
  const { target } = req;
  if (target.role !== "engineer" || target.verifier !== true) return ok(req);
  if (req.rehearse === true) {
    const open = rehearsalCheckout(store, target.card);
    return open === null
      ? err({ kind: "store", detail: `card ${target.card} has no open rehearsal request` })
      : ok({ ...req, verifierCheckout: open });
  }
  const verifierCheckout = checkoutOf(landing, store, target.card);
  return verifierCheckout === null
    ? err({ kind: "store", detail: `card ${target.card} has no landed commit to check out` })
    : ok({ ...req, verifierCheckout });
}

/**
 * The request of a verifier with its own first message: the verifier role text, the landed
 * commit of each repo and the criteria that are its own. The caller's `--prompt` is added as
 * extra lines. The builder prompt and the card brief are not used.
 */
function withVerifierMessage(
  req: SpawnRequest,
  store: Store,
  landing: NewestLanding | null,
): SpawnRequest {
  const { target } = req;
  if (target.role !== "engineer" || target.verifier !== true) return req;
  const landed = landedCommits(landing);
  const records = cardRecords(store, target.card);
  if (req.rehearse === true) {
    const open = newestRequest(store, target.card);
    const { makeBrief: _m, brief: _b, ...rest } = req;
    return {
      ...rest,
      prompt: rehearsalMessage({
        card: target.card,
        commits: open?.commits ?? [],
        records,
        checks: open?.checks.map((c) => c.n) ?? [],
        role: REHEARSAL_PROMPT,
        ...(req.prompt === undefined ? {} : { extra: req.prompt }),
      }),
    };
  }
  const prompt = verifierMessage({
    card: target.card,
    records,
    landed,
    extra: req.prompt,
    ...(req.verifierDesign === undefined
      ? {}
      : {
          design: renderDesign(req.verifierDesign, verifierCardText(store, target.card, records)),
        }),
  });
  const { makeBrief: _m, brief: _b, ...rest } = req;
  return { ...rest, prompt };
}

/**
 * The card text that picks the verifier's design sections: the saved card text, the same text
 * the spec review chose from, else the rendered criteria.
 */
function verifierCardText(
  store: Store,
  card: string,
  records: readonly Parameters<typeof renderRecord>[0][],
): string {
  const text = store.latestCardText(card);
  return text === null
    ? records.map(renderRecord).join("\n")
    : `${text.title}\n${text.description}`;
}

/** The builder's first-message text; a seam, so a test can count the calls the verifier path makes. */
export const firstPrompts = { builder: defaultPrompt };

function defaultPrompt(target: SessionTarget): string {
  switch (target.role) {
    case "em":
      return "Start as the EM.";
    case "operator":
      return "Start as the operator.";
    case "tl":
      return `Start as the TL for project ${target.project}.`;
    case "planner":
      return `Start as the Planner for project ${target.project}.`;
    case "retro":
      return `Start the retro for ${target.period}.`;
    case "engineer":
      return `Start work on card ${target.card}.`;
    default:
      return assertNever(target);
  }
}

function firstMessage(req: SpawnRequest, brief: string | undefined): string {
  // A verifier's message is complete: the builder's repository line and card brief are not added.
  if (isVerifier(req.target)) return req.prompt ?? "";
  const base = req.prompt ?? firstPrompts.builder(req.target);
  const first =
    req.repoKey === undefined
      ? base
      : `${base}\nRepository: ${req.repoKey}. Keep all work and verification in your session worktree.`;
  return brief === undefined ? first : `${first}\n\n${brief}`;
}

/**
 * Starts one role session: the only way a session starts. Under a lock, so two spawns
 * cannot both pass the limits, it checks the limits, makes an Engineer's worktree,
 * starts the session through the runner and records it as running. An Engineer's
 * worktree gets its `worktrees` row, and its card its `cards` row with the spawn time,
 * when they have none. An Engineer placed on another machine gets a reserved row under
 * the lock; its start runs on that machine after the lock is released.
 */
export async function spawnSession(
  req: SpawnRequest,
  deps: SpawnDeps,
): Promise<Result<Spawned, SpawnError>> {
  // Placement and staging settings come from devd, not the public request.
  const {
    placedBy: _placedBy,
    verifierStagingProject: _stagingProject,
    verifierSecrets: _secrets,
    verifierCheckout: _checkout,
    verifierDesign: _design,
    ...public_
  } = req;
  const chosen = withChoice(public_);
  // The landing is read once: the verifier message and the start event both name it.
  const { target } = chosen;
  const wants = target.role === "engineer" && target.verifier === true;
  const rehearsing = wants && req.rehearse === true;
  const landing = startLanding(deps.store, chosen, req.landingSeq, rehearsing);
  if (wants && req.landingSeq !== undefined && landing === null)
    return err({
      kind: "store",
      detail: `card ${target.card} has no landing with seq ${req.landingSeq}`,
    });
  const verifierStagingProject = stagingProjectOf(deps, chosen, landing, rehearsing);
  const secrets = await verifierSecretsOf(verifierStagingProject, wants, target, deps);
  if (!secrets.ok) return err({ kind: "secret", detail: secrets.error });
  const result = await startSession(
    {
      ...chosen,
      verifierStagingProject,
      verifierSecrets: secrets.value,
      ...(await readVerifierDesign(wants, deps)),
    },
    deps,
    landing,
  );
  if (result.ok) recordStart(deps.store, target, result.value.sessionId, landing, rehearsing);
  return result;
}

/** The landing that a verifier start names: none for a rehearsal, else the one by `seq` or the newest. */
function startLanding(
  store: Store,
  req: Pick<SpawnRequest, "target">,
  seq: number | undefined,
  rehearsing: boolean,
): NewestLanding | null {
  const { target } = req;
  if (target.role !== "engineer" || target.verifier !== true || rehearsing) return null;
  return seq === undefined
    ? store.newestLanding(target.card)
    : store.landingBySeq(target.card, seq);
}

/**
 * The project whose staging access a start gets: a verifier's, once HQ confirms the card and its
 * project (a rehearsal has no landing, so the card's repository alone confirms it), else an
 * Engineer's own.
 */
function stagingProjectOf(
  deps: Pick<SpawnDeps, "projects" | "store">,
  chosen: SpawnRequest,
  landing: NewestLanding | null,
  rehearsing: boolean,
): string | undefined {
  const { target } = chosen;
  if (target.role !== "engineer" || target.tester === true) return undefined;
  if (target.verifier !== true) return chosen.project ?? undefined;
  return rehearsing || landing?.commit != null
    ? confirmedVerifierProject(
        deps.projects,
        deps.store,
        target.card,
        chosen.project,
        landing,
        chosen.repoKey,
      )
    : undefined;
}

/**
 * The start events of a verifier start. A landing's start writes `verify.started`; a rehearsal is
 * no run of a landing, so it writes only its own `rehearsal.started`.
 */
function recordStart(
  store: Store,
  target: SessionTarget,
  session: string,
  landing: NewestLanding | null,
  rehearsing: boolean,
): void {
  if (target.role !== "engineer") return;
  if (rehearsing) {
    const open = newestRequest(store, target.card);
    if (open !== null)
      store.appendEvent("rehearsal.started", { card: target.card, request: open.id, session });
  } else if (landing?.commit != null) {
    recordVerifyStarted(store, target.card, session, { commit: landing.commit, seq: landing.seq });
  }
}

/** The design for a verifier start; a read that throws gives none, so it never blocks the start. */
async function readVerifierDesign(
  wants: boolean,
  deps: SpawnDeps,
): Promise<{ verifierDesign?: DesignRead }> {
  if (!wants || deps.design === undefined) return {};
  try {
    const design = await deps.design();
    return design === null ? {} : { verifierDesign: design };
  } catch {
    return {};
  }
}

/**
 * The values of the project's `verifier_secrets`, for a verifier only. A project with no map, and
 * every other session, get none. A secret that cannot be read refuses the start; the error names
 * the variable and the step, never a value.
 */
async function verifierSecretsOf(
  project: string | undefined,
  wants: boolean,
  target: SessionTarget,
  deps: SpawnDeps,
): Promise<Result<Readonly<Record<string, string>> | undefined, string>> {
  const map = project === undefined ? undefined : deps.projects?.[project]?.verifier_secrets;
  if (!wants || target.role !== "engineer" || target.tester === true) return ok(undefined);
  if (map === undefined || Object.keys(map).length === 0) return ok(undefined);
  const read =
    deps.secretReader ??
    (async () => err("this machine has no staging_signin entry to read secrets with"));
  return readVerifierSecrets(map, read);
}

/** The project's own tracker key for a verifier start of that project; no other start gets it. */
function trackerKeyOf(
  req: { readonly target: SessionTarget; readonly verifierStagingProject?: string | undefined },
  deps: Pick<SpawnDeps, "trackerKeys">,
): Record<string, string> | undefined {
  if (req.target.role !== "engineer" || req.target.verifier !== true) return undefined;
  const { trackerKeys } = deps;
  return trackerKeys === undefined
    ? undefined
    : verifierTrackerKey(trackerKeys.config, req.verifierStagingProject, trackerKeys.env);
}

/** True when a machine of `machines` lists `runner` in its `engineer_runners`; `only` limits it to one alias. */
export function machineListsRunner(
  machines: Readonly<Record<string, { readonly engineer_runners?: readonly string[] | undefined }>>,
  runner: string,
  only?: string,
): boolean {
  return Object.entries(machines).some(
    ([alias, machine]) =>
      (only === undefined || only === alias) && machine.engineer_runners?.includes(runner) === true,
  );
}

/** True on a standalone macOS install that sets `engineer_runners.codex`: the main machine runs Codex. */
export function standaloneCodexHost(
  config: Pick<Config, "engineer_runners"> & { readonly machines?: unknown; readonly hq?: unknown },
  platform: string,
): boolean {
  return (
    platform === "darwin" &&
    standaloneInstall(config) &&
    config.engineer_runners?.codex !== undefined
  );
}

/** Why the main machine of a standalone install cannot run Codex, or null when it can. */
function localCodexRefusal(local: NonNullable<SpawnDeps["localCodex"]>): string | null {
  if (!local.configured) return "runner codex is disabled: set engineer_runners.codex.home";
  return local.darwin ? null : "a Codex Engineer needs macOS or a worker machine";
}

export function runnerPlacement(req: SpawnRequest, deps: SpawnDeps): Result<SpawnDeps, SpawnError> {
  const alternate = alternateLaunch(req.target);
  if (alternate === undefined) return ok(deps);
  if (alternate.runner === "codex" && deps.localCodex !== undefined) {
    const reason = localCodexRefusal(deps.localCodex);
    return reason === null
      ? ok(deps)
      : err({ kind: "limit", refusal: spawnRefusal("no-free-machine", reason) });
  }
  const machines = Object.fromEntries(
    Object.entries(deps.machines ?? {}).filter(([alias, machine]) =>
      machineListsRunner({ [alias]: machine }, alternate.runner, req.machine),
    ),
  );
  return Object.keys(machines).length === 0
    ? err({
        kind: "limit",
        refusal: spawnRefusal(
          "no-free-machine",
          `no eligible ${alternate.runner} worker; add it to the worker's engineer_runners list in the coordinator config`,
        ),
      })
    : ok({ ...deps, machines });
}

async function startSession(
  req: SpawnRequest,
  deps: SpawnDeps,
  landing: NewestLanding | null,
): Promise<Result<Spawned, SpawnError>> {
  const prepared = placeable(req, deps, landing);
  if (!prepared.ok) return prepared;
  ({ req, deps } = prepared.value);
  // A named machine that cannot take the Engineer, or a card with retained work, refuses
  // before any machine is probed or started.
  if (
    req.target.role === "engineer" &&
    req.machine !== undefined &&
    req.existingWorktree === undefined
  ) {
    const fault = namedMachineRefusal(req, deps.machines, req.target.verifier === true);
    if (fault !== null)
      return err({ kind: "limit", refusal: spawnRefusal(fault.code, fault.detail) });
    const retained = retainedRespawn(req, deps);
    if (!retained.ok) return retained;
  }
  // The probe, the sync and the wake wait on other machines, so they run before the lock is taken.
  const probed = await probeMachines(req, deps);
  const intents = new SpawnIntents(deps.store, crypto.randomUUID());
  let probe: Probe = { ...probed, syncFailed: new Map() };
  let spawned: Result<Spawned | PendingRemote | PendingLocal, SpawnError>;
  const stopRenewal = intents.keepAlive(deps.clock);
  try {
    probe = await syncStale(deps, probed, intents);
    deps = await withLoads(req, deps, probe.reachable);
    deps = await withHomes(req, deps, probe.reachable);
    await refreshChecks(req, deps, probe.reachable, intents);
    spawned = await reserve(req, deps, probe.reachable, intents, (d) => {
      deps = d;
    });
  } finally {
    stopRenewal();
    // A remote row is written by now, and a row is what the idle check counts.
    intents.release();
  }
  const result: Result<Spawned, SpawnError> = !spawned.ok
    ? spawned
    : "pending" in spawned.value
      ? await startRemote(spawned.value.pending, req, deps)
      : "local" in spawned.value
        ? await startAfterRelease(deps, spawned.value.local)
        : ok(spawned.value);
  return result.ok ? result : err(namingStale(result.error, probe, deps));
}

/** Wakes a machine when none has room, then reserves or starts under the sessions lock. */
async function reserve(
  req: SpawnRequest,
  deps: SpawnDeps,
  reachable: ReadonlySet<string>,
  intents: SpawnIntents,
  useDeps: (deps: SpawnDeps) => void,
): Promise<Result<Spawned | PendingRemote | PendingLocal, SpawnError>> {
  const woken = await wakeMachine(req, deps, reachable, intents);
  if (!woken.ok) return err({ kind: "limit", refusal: woken.error });
  // A machine just started has no result yet: its checks run before the locked placement reads them.
  const started = new Set([...woken.value].filter((alias) => !reachable.has(alias)));
  await refreshChecks(req, deps, started, intents);
  // Nor has it a home read: the clone paths of its slots lie in the home it prints now.
  deps = await withHomes(req, deps, started);
  useDeps(deps);
  if (automaticFill() !== undefined) return reserveAutomatic(req, deps, woken.value);
  const lock = await sessionsLock(deps);
  if (!lock.ok) return err({ kind: "lock", detail: lock.error });
  try {
    const admitted = await spawnLocked(req, deps, woken.value, undefined, undefined, true);
    traceLock(deps, "admission-complete");
    return admitted;
  } finally {
    lock.value.release();
    traceLock(deps, "lock-release");
  }
}

/**
 * Starts the detail of an automatic-fill refusal that only waits: the spawn lock was held or
 * the admission deadline ended. The tick retries on a later pass and logs no error.
 */
export const ADMISSION_DEFERRED = "admission deferred: ";

/** One bounded admission attempt. The only write is spawnLocked's remote reservation. */
async function reserveAutomatic(
  req: SpawnRequest,
  deps: SpawnDeps,
  reachable: ReadonlySet<string>,
): Promise<Result<Spawned | PendingRemote | PendingLocal, SpawnError>> {
  const fill = automaticFill();
  const refuse = (detail: string): Result<never, SpawnError> => err({ kind: "automatic", detail });
  if (
    !fill ||
    req.target.role !== "engineer" ||
    req.project !== fill.project ||
    (req.noHq !== true && !(deps.machines === undefined && req.machine === HQ)) ||
    (fill.verifier === true && req.target.verifier !== true) ||
    (fill.alternateLead !== undefined && req.repo !== fill.alternateLead.repo)
  )
    return refuse("invalid internal automatic-fill context");
  const deadline = clockDeadline(deps.clock, Math.max(0, Math.min(5_000, fill.remainingMs())));
  const abort = new AbortController();
  const parent = currentCallScope()?.signal;
  const signal = parent ? AbortSignal.any([parent, abort.signal]) : abort.signal;
  const expired = () => signal.aborted || deadline.expired();
  if (expired()) return refuse(`${ADMISSION_DEFERRED}admission deadline expired`);
  const policy = await policyLock(deps.lockDir, deps.clock, deadline.remainingMs());
  if (!policy.ok) return refuse(`${ADMISSION_DEFERRED}${describeLockError(policy.error)}`);
  try {
    if (expired()) return refuse(`${ADMISSION_DEFERRED}admission deadline expired`);
    const session = await sessionsLock(deps, deadline.remainingMs());
    if (!session.ok) return refuse(`${ADMISSION_DEFERRED}${session.error}`);
    const children = new Set<Promise<unknown>>();
    try {
      if (expired()) return refuse(`${ADMISSION_DEFERRED}admission deadline expired`);
      const pending = inCallScope(
        { signal, label: "automatic admission", limitMs: deadline.remainingMs(), children },
        () =>
          spawnLocked(
            req,
            deps,
            reachable,
            async () => {
              const config = await automaticPolicy(
                fill,
                req.env,
                deps.store,
                (machine) =>
                  machine === HQ
                    ? deps.runner
                    : deps.worker
                      ? runnerFor(machine, deps.worker, deps.runner, deps.clock, (ref) =>
                          currentProbe(deps.store, ref, machine),
                        )
                      : undefined,
                { signal, timeoutMs: deadline.remainingMs() },
              );
              return expired() ? err(`${ADMISSION_DEFERRED}admission deadline expired`) : config;
            },
            () => {
              if (expired()) return `${ADMISSION_DEFERRED}admission deadline expired`;
              return policy.value.owns() && session.value.owns()
                ? null
                : "admission lock ownership was lost";
            },
            true,
          ),
      );
      const result = await deadline.within(pending);
      if (!result.done) {
        abort.abort();
        await pending.catch(() => undefined);
        return refuse(`${ADMISSION_DEFERRED}admission deadline expired`);
      }
      return result.value;
    } finally {
      abort.abort();
      await Promise.allSettled(children);
      traceLock(deps, "admission-complete");
      session.value.release();
      traceLock(deps, "lock-release");
    }
  } finally {
    policy.value.release();
  }
}

/** Manual starts refresh here; tick already refreshed before its bounded final admission. */
async function admissionDeps(
  req: SpawnRequest,
  deps: SpawnDeps,
  admit?: () => Promise<Result<Config, string>>,
): Promise<Result<SpawnDeps, SpawnError>> {
  if (admit === undefined) {
    await markGone(
      deps.store.liveSessions().filter((r) => r.machine === HQ),
      deps,
      "spawn.ts:gone-check",
      deps.goneBudgetMs,
    );
    return ok(deps);
  }
  const current = await admit();
  if (!current.ok) return err({ kind: "automatic", detail: current.error });
  const alternate = alternateLaunch(req.target);
  const disabled = alternate === undefined ? null : runnerRefusal(current.value, alternate.runner);
  if (disabled !== null) return err({ kind: "automatic", detail: disabled });
  return runnerPlacement(req, {
    ...deps,
    machines: current.value.machines,
    maxEngineers: current.value.maxEngineers,
  });
}

/** Stops the finished Tester of the card, so the Engineer takes its place. */
async function stopTesters(req: SpawnRequest, deps: SpawnDeps): Promise<Result<null, SpawnError>> {
  const testers = idleTesters(req.target, deps.store.liveSessions());
  if (testers.length === 0) return ok(null);
  for (const row of testers) {
    const runner = row.machine === HQ ? deps.runner : deps.runnerFor?.(row.machine);
    const stopped = await runner?.stop(refOf(row));
    if (stopped === undefined || !stopped.ok)
      return err({
        kind: "limit",
        refusal: spawnRefusal(
          "engineer-running",
          `the Tester of card ${row.card_id ?? ""} did not stop (${row.name})`,
        ),
      });
    deps.store.recordSessionExit(row.session_id, "stop", undefined, {
      actor: "devd",
      reason: TESTER_REPLACED,
    });
    if (row.machine === HQ) deps.slots?.releaseNamed(row.name);
  }
  return ok(null);
}

/** The refusal of a held provider, then of the issue allowlist, then of the start gate, that stops a start; null when none. */
async function startRefusal(req: SpawnRequest, deps: SpawnDeps): Promise<SpawnError | null> {
  const { target } = req;
  // A held provider starts nothing: the refusal is a wait, before any slot, worktree or stop.
  const held =
    deps.onWorker === true
      ? null
      : heldRefusal(
          deps.store,
          target.role === "engineer" && req.launch?.runner === "codex" ? "codex" : "claude",
          deps.clock.now(),
        );
  if (held !== null) return { kind: "preflight", detail: held };
  const unlisted =
    target.role === "engineer"
      ? issueAllowlistRefusal({ projects: deps.projects }, req.project, target.card)
      : null;
  if (unlisted !== null) return { kind: "automatic", detail: unlisted };
  const gated = await req.startGate?.();
  return gated === undefined || gated === null ? null : { kind: "preflight", detail: gated };
}

/** `spawnSession` for a caller that already holds the sessions lock, which is not re-entrant. */
export async function spawnLocked(
  req: SpawnRequest,
  deps: SpawnDeps,
  reachable: ReadonlySet<string> = new Set(),
  admit?: () => Promise<Result<Config, string>>,
  beforeReserve?: () => string | null,
  deferStart = false,
): Promise<Result<Spawned | PendingRemote | PendingLocal, SpawnError>> {
  const { store } = deps;
  req = withChoice(req);
  const target = req.target;
  const current = await admissionDeps(req, deps, admit);
  if (!current.ok) return current;
  deps = current.value;
  const existing = await prepareExisting(req, deps);
  if (!existing.ok) return existing;
  req = existing.value;
  const barred = await startRefusal(req, deps);
  if (barred !== null) return err(barred);
  const refusal = migrationRefusal(req, store);
  if (refusal !== null) return err(refusal);
  const limits = limitCheck(req, deps, reachable);
  if (!limits.ok) return err({ kind: "limit", refusal: limits.error });
  const replaced = await stopTesters(req, deps);
  if (!replaced.ok) return replaced;
  const landingRefusal = verifierLandingRefusal(req, store);
  if (landingRefusal !== null) return err(landingRefusal);
  const placed = limits.value;
  if (target.role === "engineer" && placed !== null)
    store.appendEvent("spawn.placed", {
      card: target.card,
      machine: placed.machine,
      ...(placed.skippedForLoad === undefined
        ? {}
        : { skipped_for_load: placed.skippedForLoad.map((k) => ({ ...k })) }),
    });
  if (target.role === "engineer" && placed !== null && placed.machine !== HQ)
    return reserveRemote(req, deps, target, placed, beforeReserve);
  return startReservedLocal(req, deps, target, deferStart);
}

/** Writes the row (and any supervision or migration event) under the lock; the start itself runs after it is released. */
async function startReservedLocal(
  req: SpawnRequest,
  deps: SpawnDeps,
  target: SessionTarget,
  deferStart: boolean,
): Promise<Result<Spawned | PendingLocal, SpawnError>> {
  const { store } = deps;
  // The row and the event go in before the start; a start that fails removes the row.
  const id = req.sessionId ?? crypto.randomUUID();
  const reserved = writeReservation(req, deps, id, {
    session_id: id,
    name: sessionName(target),
    role: target.role,
    ...repositoryFields(req),
    card_id: target.role === "engineer" ? target.card : null,
    ...choiceFields(target),
    project:
      target.role === "tl" || target.role === "planner" ? target.project : (req.project ?? null),
    machine: HQ,
    runtime: PENDING_RUNTIME,
    handle: PENDING_HANDLE,
    cwd: req.cwd,
    status: "running",
    started_at: deps.clock.now(),
  });
  if (!reserved.ok) return reserved;
  // A start with no chosen id lets the runner pick its own; its row replaces the placeholder.
  const own =
    req.sessionId === undefined && req.migration === undefined && req.localSupervision !== true;
  const start = async (): Promise<Result<Spawned, SpawnError>> => {
    const result = own
      ? await startLocal({ ...req, reservation: id }, deps)
      : await startLocal(req, deps, id);
    if (!result.ok) dropLocalReservation(store, id);
    else if (result.value.sessionId !== id) dropLocalReservation(store, id);
    return result;
  };
  return deferStart ? ok({ local: start }) : start();
}

/** The lock's trace: admission ends, the lock is released, then the session start begins. */
function traceLock(deps: Pick<SpawnDeps, "lockDir" | "clock">, step: string): void {
  try {
    appendFileSync(join(deps.lockDir, "spawn.lock.trace"), `${deps.clock.now()} ${step}\n`);
  } catch {
    // A trace that cannot be written never fails a spawn.
  }
}

/** Runs a reserved start after the sessions lock was released. */
function startAfterRelease(
  deps: SpawnDeps,
  start: () => Promise<Result<Spawned, SpawnError>>,
): Promise<Result<Spawned, SpawnError>> {
  traceLock(deps, "session-start-begin");
  return start();
}

function verifierLandingRefusal(req: SpawnRequest, store: Store): SpawnError | null {
  const { target, landingSeq, expectedLandingCommit } = req;
  if (expectedLandingCommit === undefined) return null;
  if (target.role !== "engineer" || target.verifier !== true || landingSeq === undefined)
    return { kind: "store", detail: "a landing expectation requires a verifier and landing seq" };
  if (
    req.localSupervision !== true &&
    req.project != null &&
    hasLocalSupervisor(store, req.project, target.card)
  )
    return { kind: "store", detail: "the card has a local supervisor" };
  const current = store.newestLanding(target.card);
  return current?.seq === landingSeq && current.commit === expectedLandingCommit
    ? null
    : { kind: "store", detail: "the verifier landing changed before reservation" };
}

function repositoryFields(req: SpawnRequest): { repo_key?: string; clone_root?: string } {
  return {
    ...(req.repoKey === undefined ? {} : { repo_key: req.repoKey }),
    ...(req.cloneRoot === undefined && req.repoKey === undefined
      ? {}
      : { clone_root: req.cloneRoot ?? req.repo ?? req.cwd }),
  };
}

function migrationRefusal(req: SpawnRequest, store: Store): SpawnError | null {
  if (req.target.role !== "engineer" || req.migration === undefined) return null;
  const other = migrationInProgress(store, req.target.card, req.migration.finished);
  return other === null ? null : { kind: "migration", card: req.target.card, other };
}

/** The other migration card in progress, or null; see `migrationCandidates` and D3. */
function migrationInProgress(
  store: Store,
  card: string,
  finished: ReadonlySet<string>,
): string | null {
  return migrationCandidates(store, card).find((other) => !finished.has(other)) ?? null;
}

/** Takes the Engineer's slot when this machine has a ledger, then starts it here. */
async function startLocal(
  req: SpawnRequest,
  deps: SpawnDeps,
  reservedId?: string,
): Promise<Result<Spawned, SpawnError>> {
  const target = req.target;
  const run = reservedId === undefined ? req : { ...req, sessionId: reservedId };
  if (target.role !== "engineer" || deps.slots === undefined) return startHere(run, deps, null);
  const own = req.sessionId === undefined ? undefined : { sessionId: req.sessionId };
  const taken = await deps.slots.take(sessionName(target), process.pid, own);
  if (!taken.ok) return err(slotError(taken.error));
  return startHere(run, deps, taken.value);
}

/** The refusal for a take the cap or a bad cap turned away. */
export function boxRefusal(detail: string): Refusal<SpawnCode> {
  return spawnRefusal("box-full", detail);
}

/** A refused take as a spawn error: the cap is a limit, the rest are a lock or a session failure. */
function slotError(error: SlotError): SpawnError {
  switch (error.kind) {
    case "full":
    case "bad-cap":
      return { kind: "limit", refusal: boxRefusal(error.detail) };
    case "lock":
      return { kind: "lock", detail: error.detail };
    case "io":
      return { kind: "session", error: { kind: "start-failed", detail: error.detail } };
    default:
      return assertNever(error);
  }
}

/** Makes and prepares the card's worktree and records it. */
async function engineerWorktree(
  repoDir: string,
  card: Extract<SessionTarget, { role: "engineer" }>["card"],
  deps: SpawnDeps,
  existingPath?: string,
): Promise<Result<string, SpawnError>> {
  if (existingPath !== undefined) {
    const found = await inspectExistingWorktree(
      repoDir,
      existingPath,
      gitRunner({ clock: deps.clock, logger: deps.logger, env: {} }),
    );
    if (!found.ok) return err({ kind: "worktree", detail: found.error });
    deps.store.recordWorktree({
      card_id: card,
      machine: HQ,
      path: found.value.path,
      branch: found.value.branch,
      clone_root: found.value.root,
      retained: true,
      created_at: deps.clock.now(),
    });
    return ok(found.value.path);
  }
  // D6: a row of the card in this clone gives its path and branch. With none (or a row of
  // another clone, a move), a built path that another row of the machine holds is refused
  // before anything is made.
  const root = await cloneRoot(repoDir, deps);
  if (!root.ok) return err({ kind: "worktree", detail: root.error });
  const kept = deps.store.getWorktree(card, HQ);
  const row =
    kept !== null && dirname(kept.path) === dirname(builtWorktreePath(root.value, card))
      ? kept
      : null;
  if (row === null) {
    const path = builtWorktreePath(root.value, card);
    const held = deps.store.worktreeAtPath(HQ, path);
    if (held !== null && held.card_id !== card)
      return err({
        kind: "worktree",
        detail: `${path} is held by the worktree row of ${held.card_id}`,
      });
  }
  const worktree = await cardWorktree(
    repoDir,
    card,
    deps,
    row === null ? undefined : { path: row.path, branch: row.branch },
  );
  if (!worktree.ok) return err({ kind: "worktree", detail: worktree.error });
  const cwd = worktree.value;
  const prepared = await prepareWorktree(cwd, withNeeds(deps, card));
  if (!prepared.ok) return err({ kind: "setup", detail: prepared.error });
  deps.store.recordWorktree({
    card_id: card,
    machine: HQ,
    path: cwd,
    branch: row?.branch ?? worktreeBranch(card),
    created_at: deps.clock.now(),
  });
  return ok(cwd);
}

/** True for a card of several repositories. */
function severalRepos(req: Pick<SpawnRequest, "repos">): boolean {
  return req.repos !== undefined && req.repos.length > 1;
}

/** The refusal when two keys name one clone, which would share one worktree; else null. */
async function sharedClone(
  repos: NonNullable<SpawnRequest["repos"]>,
  deps: SpawnDeps,
): Promise<string | null> {
  const roots = new Map<string, string>();
  for (const repo of repos) {
    const root = await cloneRoot(repo.path, deps);
    if (!root.ok) return `${repo.key}: ${root.error}`;
    const same = roots.get(root.value);
    if (same !== undefined) return `repositories ${same} and ${repo.key} are one clone`;
    roots.set(root.value, repo.key);
  }
  return null;
}

/** A worktree `engineerWorktrees` made or found for one repo, with the repo's row before it. */
type MadeRepoWorktree = {
  readonly key: string;
  readonly worktree: MadeWorktree;
  readonly before: WorktreeRow | undefined;
};

/** The worktree row of one repo of a card of several repositories. */
function repoWorktreeRow(
  card: string,
  key: string,
  worktree: MadeWorktree,
  deps: SpawnDeps,
): WorktreeRow {
  return {
    card_id: card,
    machine: HQ,
    path: worktree.path,
    branch: worktree.branch,
    clone_root: worktree.root,
    repo_key: key,
    created_at: deps.clock.now(),
  };
}

/**
 * Removes what a failed `engineerWorktrees` made, last first. The undo can fail after the
 * directory is gone, so the directory decides the row: a leftover this call made is
 * tracked; else the row is again the one the repo had.
 */
async function undoWorktrees(
  card: string,
  made: readonly MadeRepoWorktree[],
  deps: SpawnDeps,
): Promise<void> {
  for (const m of made.toReversed()) {
    await undoCardWorktree(m.worktree, deps);
    if (m.worktree.madeWorktree && existsSync(m.worktree.path))
      deps.store.recordWorktree(repoWorktreeRow(card, m.key, m.worktree, deps));
    else if (m.before === undefined) deps.store.deleteWorktree(card, HQ, m.key);
    else deps.store.recordWorktree(m.before);
  }
}

/**
 * Makes one worktree per repo of a card of several repositories, the primary first, and
 * stores the membership. When one fails, what this call made is removed again.
 */
async function engineerWorktrees(
  repos: NonNullable<SpawnRequest["repos"]>,
  card: Extract<SessionTarget, { role: "engineer" }>["card"],
  deps: SpawnDeps,
): Promise<Result<string[], SpawnError>> {
  const { store } = deps;
  const oneClone = await sharedClone(repos, deps);
  if (oneClone !== null) return err({ kind: "worktree", detail: oneClone });
  const wroteMembership = store.cardRepos(card).length === 0;
  const member = store.setCardRepos(
    card,
    repos.map((r) => ({ repo_key: r.key, clone_root: r.path })),
  );
  if (!member.ok)
    return err({ kind: "worktree", detail: `the card's repositories: ${member.error.kind}` });
  const made: MadeRepoWorktree[] = [];
  let failure: SpawnError | null = null;
  for (const repo of repos) {
    const worktree = await makeCardWorktree(repo.path, card, deps);
    if (!worktree.ok) {
      failure = { kind: "worktree", detail: `${repo.key}: ${worktree.error}` };
      break;
    }
    const before = store.worktreesOf(card, HQ).find((w) => w.repo_key === repo.key);
    made.push({ key: repo.key, worktree: worktree.value, before });
    const prepared = await prepareWorktree(worktree.value.path, withNeeds(deps, card));
    if (!prepared.ok) {
      failure = { kind: "setup", detail: `${repo.key}: ${prepared.error}` };
      break;
    }
    store.recordWorktree(repoWorktreeRow(card, repo.key, worktree.value, deps));
  }
  if (failure === null) return ok(made.map((m) => m.worktree.path));
  await undoWorktrees(card, made, deps);
  if (wroteMembership) store.setCardRepos(card, []);
  return err(failure);
}

/** The clone of each landed repo of a verifier, from the request's repos or its one clone. */
function checkoutClones(
  req: SpawnRequest,
  checkout: VerifierCheckout,
): Result<{ clone: string; commit: string }[], string> {
  if (checkout.landed.length === 1 && checkout.landed[0]?.repo_key == null)
    return ok([{ clone: req.cloneRoot ?? req.cwd, commit: checkout.landed[0]?.commit ?? "" }]);
  const out: { clone: string; commit: string }[] = [];
  for (const repo of req.repos ?? []) {
    const landed = checkout.landed.find((l) => l.repo_key === repo.key);
    if (landed !== undefined) out.push({ clone: repo.path, commit: landed.commit });
  }
  return out.length === checkout.landed.length
    ? ok(out)
    : err("a landed repository has no clone on this machine");
}

/** `owner/name` of a git remote URL (HTTPS or SSH, with or without `.git`), lower case; else null. */
function remoteSlug(url: string): string | null {
  const m = /[:/]([^/:]+\/[^/:]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m?.[1]?.toLowerCase() ?? null;
}

/** Whether the origin remote of this clone is the repository devd is released from. */
async function isReleaseClone(clone: string, deps: SpawnDeps): Promise<boolean> {
  const wanted = (deps.releaseRepo?.env || deps.releaseRepo?.config || "").trim().toLowerCase();
  if (wanted === "") return false;
  const origin = await git(clone, ["remote", "get-url", "origin"], deps);
  return origin.ok && remoteSlug(origin.value) === wanted;
}

/** The installed devd version from `devd --version`; empty when it cannot be read. */
async function installedVersion(deps: SpawnDeps): Promise<string> {
  const res = await (deps.exec ?? run)(
    {
      cmd: "devd",
      args: ["--version"],
      purpose: "read the installed devd version",
      timeoutMs: 10_000,
    },
    { clock: deps.clock, logger: deps.logger },
  );
  return res.ok && res.value.exitCode === 0
    ? (res.value.stdout.trim().split("\n")[0] ?? "").trim()
    : "";
}

/**
 * The repos of the release repository with each commit moved to the commit of the tag of the
 * installed devd version, so a post-deploy script runs code of the schema the live store has.
 * That tag holds the landed commit. When the version, the tag or the hold cannot be read, the
 * verifier does not start: the landed commit may hold an older schema than the store. A repo
 * with another origin has no such tag and keeps its landed commit.
 */
async function onInstalledRelease(
  repos: readonly { clone: string; commit: string }[],
  deps: SpawnDeps,
): Promise<Result<{ clone: string; commit: string }[], string>> {
  const release: boolean[] = [];
  for (const r of repos) release.push(await isReleaseClone(r.clone, deps));
  if (!release.includes(true)) return ok([...repos]);
  const version = await installedVersion(deps);
  if (version === "") return err("cannot read the installed devd version to pick the release");
  const out: { clone: string; commit: string }[] = [];
  for (const [i, { clone, commit }] of repos.entries()) {
    if (!release[i]) {
      out.push({ clone, commit });
      continue;
    }
    const ref = `refs/tags/v${version}^{commit}`;
    let tag = await git(clone, ["rev-parse", "--verify", "--quiet", ref], deps);
    if (!tag.ok) {
      await git(clone, ["fetch", "--tags"], deps);
      tag = await git(clone, ["rev-parse", "--verify", "--quiet", ref], deps);
    }
    if (!tag.ok) return err(`${clone} has no tag v${version} of the installed release`);
    const holds = await git(clone, ["merge-base", "--is-ancestor", commit, tag.value], deps);
    if (!holds.ok)
      return err(`tag v${version} of ${clone} does not hold the landed commit ${commit}`);
    out.push({ clone, commit: tag.value });
  }
  return ok(out);
}

/**
 * A verifier's cwd: a detached checkout of each landed commit, the primary repo first. No
 * card worktree is made, read or recorded; the checkouts go when the landing is settled.
 */
async function verifierWorktrees(
  req: SpawnRequest,
  card: string,
  deps: SpawnDeps,
): Promise<Result<{ cwd: string; worktrees?: string[] }, SpawnError>> {
  if (req.verifierCheckout === undefined)
    return err({ kind: "worktree", detail: "a verifier needs the landed commit to check out" });
  const clones = checkoutClones(req, req.verifierCheckout);
  if (!clones.ok) return err({ kind: "worktree", detail: clones.error });
  // A rehearsal checks out the branch commit: the change is not installed, so no release is read.
  const repos =
    req.verifierCheckout.rehearsal !== true && hasPostDeploy(cardRecords(deps.store, card))
      ? await onInstalledRelease(clones.value, deps)
      : ok(clones.value);
  if (!repos.ok) return err({ kind: "worktree", detail: repos.error });
  const made = await makeVerifierCheckouts(
    card,
    req.verifierCheckout.suffix,
    repos.value,
    deps,
    req.verifierCheckout.ref,
  );
  if (!made.ok) return err({ kind: "worktree", detail: made.error });
  for (const m of made.value) recordCheckout(deps.store, card, HQ, req.verifierCheckout, m);
  const paths = made.value.map((m) => m.path);
  return ok({ cwd: paths[0] ?? req.cwd, ...(paths.length > 1 ? { worktrees: paths } : {}) });
}

/** The session's cwd: an Engineer's worktree, with every root for a card of several repos. */
async function sessionWorktrees(
  req: SpawnRequest,
  deps: SpawnDeps,
): Promise<Result<{ cwd: string; worktrees?: string[] }, SpawnError>> {
  const target = req.target;
  if (target.role !== "engineer") return ok({ cwd: req.cwd });
  if (target.verifier === true) return verifierWorktrees(req, target.card, deps);
  if (req.repos !== undefined && severalRepos(req)) {
    const made = await engineerWorktrees(req.repos, target.card, deps);
    if (!made.ok) return made;
    return ok({ cwd: made.value[0] ?? req.cwd, worktrees: made.value });
  }
  const made = await engineerWorktree(
    req.cloneRoot ?? req.cwd,
    target.card,
    deps,
    req.existingWorktree,
  );
  return made.ok ? ok({ cwd: made.value }) : made;
}

/** The one command the release Engineer may run without a permission prompt. */
const RELEASE_TOOL = "Bash(scripts/release.sh:*)";
const RELEASE_TITLE = /^Release \d+\.\d+\.\d+$/;

/** No tool is allowed, except for the Engineer of a `Release <version>` card. */
export function engineerAllowedTools(title: string | undefined): readonly string[] {
  return title !== undefined && RELEASE_TITLE.test(title) ? [RELEASE_TOOL] : [];
}

/**
 * The local start: the worktree, the session and the rows. An Engineer's `slot` is held
 * from before this runs and is removed again when the start fails: a slot holds the
 * pid of the session's tmux server or nothing.
 */
export async function startHere(
  req: SpawnRequest,
  deps: SpawnDeps,
  slot: Slot | null,
): Promise<Result<Spawned, SpawnError>> {
  // The brief saves the card text, so it is made first: the class comes from that text.
  const brief = req.makeBrief === undefined ? req.brief : await req.makeBrief();
  const stamped = stampEngineerClass(req, deps);
  const result = await startOn(req, deps, slot, stamped, brief);
  if (!result.ok) {
    slot?.release();
    if (stamped)
      deps.store.deleteUnspawnedCard(
        CardId.parse(req.target.role === "engineer" ? req.target.card : ""),
      );
  }
  return result;
}

/** The project's extra writable paths for the sandbox of an Engineer's launch. */
function writableOfProject(
  projects: SpawnDeps["projects"],
  project: string | null | undefined,
): { extraWritable?: readonly string[] } {
  return project == null ? {} : { extraWritable: projects?.[project]?.engineer_writable ?? [] };
}

async function startOn(
  req: SpawnRequest,
  deps: SpawnDeps,
  slot: Slot | null,
  stamped: boolean,
  brief: string | undefined,
): Promise<Result<Spawned, SpawnError>> {
  const { store } = deps;
  const target = req.target;
  const made = await sessionWorktrees(req, deps);
  if (!made.ok) return made;
  const { cwd, worktrees } = made.value;
  const base = firstMessage(req, brief);
  if (target.role === "engineer") await captureManifest(target, base, cwd, deps);
  // A message that waited for this address (no session ran to wake) is listed in the start text.
  const { text: message, ack: ackWaiting } = withWaitingMessages(store, sessionName(target), base);
  const flavor = flavorOfTarget(target);
  const policy = releasePolicyOf(cwd);
  const split = store.operatorOn;
  const launchedAt = deps.clock.now();
  const secret = newSessionSecret();
  const earlier = noteLaunchSecret(store, req.sessionId, secret);
  let reserved = "";
  const started = await withFirstPrompt(store, sessionName(target), message, () =>
    deps.runner.start({
      target,
      cwd,
      ...(worktrees === undefined ? {} : { worktrees }),
      rolePromptFile: writeRolePrompt(deps.rolesDir, target.role, policy, flavor, split),
      firstMessage: message,
      sessionId: req.sessionId,
      ...testSessionOf(req.env),
      ...(target.role === "engineer"
        ? {
            portBase: store.portBaseOf(target.card, HQ, deps.clock.now()),
            ...writableOfProject(deps.projects, req.project),
          }
        : {}),
      beforeLaunch: (id) => {
        reserved = id;
        if (req.verifierSecrets !== undefined && Object.keys(req.verifierSecrets).length > 0)
          keepSessionSecrets(req.env, id, req.verifierSecrets);
        return reserveBeforeLaunch(req, deps, cwd, id, secret);
      },
      secret,
      env: req.env,
      ...(req.verifierSecrets === undefined ? {} : { secretEnv: req.verifierSecrets }),
      verifierStaging:
        req.verifierStagingProject === undefined
          ? undefined
          : deps.projects?.[req.verifierStagingProject]?.verifier_staging,
      verifierEnv:
        req.verifierStagingProject === undefined
          ? undefined
          : deps.projects?.[req.verifierStagingProject]?.verifier_env,
      trackerKey: trackerKeyOf(req, deps),
      tools: {
        mcpServers: {},
        allowedTools: engineerAllowedTools(
          target.role === "engineer" ? store.latestCardText(target.card)?.title : undefined,
        ),
      },
    }),
  );
  if (!started.ok) {
    dropLocalReservation(store, reserved);
    return err({ kind: "session", error: started.error });
  }
  const needsNativeId = alternateLaunch(target) !== undefined;
  if (!needsNativeId) ackWaiting();
  const session = started.value;
  let failure: SpawnError | null = null;
  if (slot !== null && deps.slots !== undefined) {
    const held = await holdSlot(slot, session, deps.slots, deps.runner, deps.clock);
    if (held !== null) {
      failure = { kind: "session", error: { kind: "start-failed", detail: held.detail } };
      // A session that is gone leaves nothing to record. One that still runs is recorded
      // so devd knows of it, but it holds no slot: the start has failed.
      if (held.stopped) {
        dropLocalReservation(store, reserved);
        return err(failure);
      }
    }
  }
  const spawned = await recordOrStop(
    () =>
      recordLocalStart(
        req,
        deps,
        session,
        cwd,
        launchedAt,
        sessionHash(store, req.sessionId, session, secret, earlier),
        stamped,
      ),
    deps,
    session,
  );
  if (!spawned.ok) return spawned;
  if (failure !== null) return err(failure);
  if (!needsNativeId) return spawned;
  const ready = await confirmLocalStart(deps, session, ackWaiting);
  return ready.ok ? spawned : ready;
}

/**
 * Records the started session. An error returned or thrown stops the session by id and drops
 * the reservation: a start ends with a recorded row or with no process.
 */
export async function recordOrStop(
  record: () => Result<Spawned, SpawnError>,
  { store, runner, clock }: Pick<SpawnDeps, "store" | "runner" | "clock">,
  session: SessionRef,
): Promise<Result<Spawned, SpawnError>> {
  let recorded: Result<Spawned, SpawnError>;
  try {
    recorded = record();
  } catch (e) {
    recorded = err({
      kind: "session",
      error: {
        kind: "start-failed",
        detail: `${e instanceof Error ? e.message : String(e)} (session ${session.sessionId})`,
      },
    });
  }
  if (!recorded.ok) {
    await stopWithRetries(runner, session, clock);
    dropLocalReservation(store, session.sessionId);
  }
  return recorded;
}

/** Explicit non-default runtimes require a matching worker and a confirmed native conversation. */
function alternateLaunch(target: SessionTarget) {
  const launch = target.role === "engineer" ? target.launch : undefined;
  return !launch || launch.runner === "claude"
    ? undefined
    : { runner: launch.runner, provider: launch.provider };
}

/** A Codex start is usable only after its hook authenticates and records the native thread. */
async function confirmLocalStart(
  { store, clock, runner }: SpawnDeps,
  session: SessionRef,
  ackWaiting: () => void,
): Promise<Result<void, SpawnError>> {
  const deadline = clock.now() + 10_000;
  while (true) {
    if (store.getSession(session.sessionId)?.native_session_id !== undefined) {
      ackWaiting();
      return ok(undefined);
    }
    if (clock.now() >= deadline) break;
    await clock.sleep(100);
  }
  const stopped = await stopWithRetries(runner, session, clock);
  if (stopped.ok) store.recordSessionExit(session.sessionId, "stop");
  const detail = stopped.ok
    ? "Codex did not register its native session ID. Check the worker's trusted devd hook."
    : `Codex did not register its native session ID and its unit could not be stopped: ${describeSessionError(stopped.error)}`;
  return err({ kind: "session", error: { kind: "start-failed", detail } });
}

/**
 * The hash to store. A session that was already running got no new secret from this start, so
 * the hash of the launch that did is recorded again as the newest, for a later repeat.
 */
function sessionHash(
  store: Store,
  sessionId: string | undefined,
  session: SessionRef,
  secret: string,
  earlier: string | null,
): string {
  if (session.alreadyRunning !== true) return hashSessionSecret(secret);
  if (sessionId !== undefined && earlier !== null)
    store.appendEvent("session.secret-hash", { session: sessionId, hash: earlier });
  return earlier ?? unmatchableHash();
}

/**
 * The hash for a running unit whose launch recorded none. Its secret is unknown, so the hash
 * is of a secret nobody holds: a check of the secret then refuses the session.
 */
function unmatchableHash(): string {
  return hashSessionSecret(newSessionSecret());
}

/**
 * A start cut off after the launch leaves a unit with no row. The hash is written before the
 * launch, so a repeat that finds that unit can still store the hash of the secret it holds.
 * Returns the hash the launch before this one recorded, or null.
 */
function noteLaunchSecret(store: Store, sessionId: string | undefined, secret: string) {
  if (sessionId === undefined) return null;
  const earlier = launchedSecretHash(store, sessionId);
  store.appendEvent("session.secret-hash", { session: sessionId, hash: hashSessionSecret(secret) });
  return earlier;
}

/** The hash the last launch of this session id recorded before it started, or null. */
function launchedSecretHash(store: Store, sessionId: string): string | null {
  const events = store.eventsOfKind("session.secret-hash");
  for (const e of events.toReversed()) {
    const d = e.data;
    if (d.session === sessionId && typeof d.hash === "string") return d.hash;
  }
  return null;
}

/** The class of the card text spawn saved, from its numbered criteria; null without any. */
function textClass(store: Store, card: string) {
  return classOfCardText(store.latestCardText(card)?.description ?? "");
}

/**
 * Stores the class of the saved card text before the model is resolved. A card without a row
 * gets one (true); a row with no class gets the class once; a stored class is kept.
 */
function stampClass(store: Store, repo: string, card: string, spawnTime: number | null): boolean {
  const id = CardId.parse(card);
  const cls = textClass(store, card);
  const inserted = store.insertCardIfMissing({
    card_id: id,
    repo,
    card_class: cls,
    spawn_time: spawnTime,
    merge_time: null,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  if (!inserted && cls !== null) store.setCardClassIfNull(id, cls);
  return inserted;
}

/** An Engineer's class is stored before its launcher picks the model. */
function stampEngineerClass(req: SpawnRequest, deps: SpawnDeps): boolean {
  if (req.target.role !== "engineer" || req.repo === null) return false;
  return stampClass(deps.store, req.repo, req.target.card, null);
}

/**
 * Stores the row of a session whose id the runner just chose, before the runner launches it:
 * the session's first command, a `devd tell`, looks the row up. `recordLocalStart` replaces it
 * with the real row; a start that fails removes it. A migration card's row is already there.
 */
function reserveBeforeLaunch(
  req: SpawnRequest,
  deps: SpawnDeps,
  cwd: string,
  id: string,
  secret: string,
): string | null {
  const { store } = deps;
  if (store.getSession(id) !== null) return null;
  const target = req.target;
  const placeholder = req.reservation;
  const written = store.atomically(() => {
    // The placeholder goes and the real row comes in one step: the name is never free between.
    if (placeholder !== undefined) dropLocalReservation(store, placeholder);
    return writeReservation(req, deps, id, {
      session_id: id,
      name: sessionName(target),
      role: target.role,
      ...repositoryFields(req),
      card_id: target.role === "engineer" ? target.card : null,
      ...choiceFields(target),
      project:
        target.role === "tl" || target.role === "planner" ? target.project : (req.project ?? null),
      machine: HQ,
      runtime: PENDING_RUNTIME,
      handle: PENDING_HANDLE,
      cwd,
      status: "running",
      started_at: deps.clock.now(),
      // A tell checks the secret too, so the hash is stored with the row.
      secret_hash: hashSessionSecret(secret),
    });
  });
  return written.ok ? null : `the session row was not stored: ${JSON.stringify(written.error)}`;
}

/** Writes the session row, and an Engineer's card row. */
function recordLocalStart(
  req: SpawnRequest,
  deps: SpawnDeps,
  session: SessionRef,
  cwd: string,
  launchedAt: number,
  secretHash: string | null,
  stamped: boolean,
): Result<Spawned, SpawnError> {
  const { store, clock } = deps;
  const target = req.target;
  const now = clock.now();
  store.atomically(() => {
    // A marked card's reserved row, under the same id, gives way to the real one.
    dropLocalReservation(store, session.sessionId);
    if (req.reservation !== undefined) dropLocalReservation(store, req.reservation);
    store.insertSession(
      {
        session_id: session.sessionId,
        name: session.name,
        role: target.role,
        ...repositoryFields(req),
        card_id: target.role === "engineer" ? target.card : null,
        ...choiceFields(target),
        project:
          target.role === "tl" || target.role === "planner"
            ? target.project
            : (req.project ?? null),
        machine: HQ,
        runtime: session.runtime,
        handle: session.handle,
        cwd,
        status: "running",
        started_at: now,
        secret_hash: secretHash,
        ...(req.verifierDesign === undefined
          ? {}
          : {
              design: {
                sha256: req.verifierDesign.sha256,
                updated_at: req.verifierDesign.updatedAt,
                in_message: designInMessage(req.verifierDesign, req.prompt ?? ""),
              },
            }),
        ...(req.by === undefined ? {} : { by: req.by }),
      },
      { ...segmentReaderOf(deps.runner)?.segmentSettings(target), at: launchedAt },
    );
  });
  if (target.role === "engineer" && req.repo !== null) {
    store.insertCardIfMissing({
      card_id: CardId.parse(target.card),
      repo: req.repo,
      card_class: textClass(store, target.card),
      spawn_time: now,
      merge_time: null,
      wall_time_ms: null,
      input_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      output_tokens: null,
    });
    if (stamped) store.setSpawnTimeIfNull(CardId.parse(target.card), now);
  }
  return ok({ address: `${HQ}/${session.name}`, sessionId: session.sessionId });
}

/** The waits between the attempts to stop a session whose slot could not be handed over. */
const STOP_RETRY_WAITS_MS = [1000, 3000];

/** Stops the session, trying again after a failure; the last result is returned. */
async function stopWithRetries(
  runner: Pick<SessionRunner, "stop">,
  session: SessionRef,
  clock: Clock,
) {
  let stop = await runner.stop(session);
  for (const wait of STOP_RETRY_WAITS_MS) {
    if (stop.ok) break;
    await clock.sleep(wait);
    stop = await runner.stop(session);
  }
  return stop;
}

/** Why a slot could not be pointed at the session's tmux server, and whether the session was stopped. */
export type SlotHold = { readonly detail: string; readonly stopped: boolean };

/**
 * Points the slot at the session's tmux server, the process that lives as long as the
 * session. When that pid cannot be read or written, the slot is removed and the session is
 * stopped: a slot holds the tmux server's pid or nothing, never the pid of this process,
 * which ends soon. A stop that fails every attempt does not keep the slot. Null means the
 * slot holds.
 */
export async function holdSlot(
  slot: Slot,
  session: SessionRef,
  ledger: Pick<SlotLedger, "serverPid">,
  runner: Pick<SessionRunner, "stop">,
  clock: Clock,
): Promise<SlotHold | null> {
  const pid = await ledger.serverPid(session.sessionId);
  const set = pid === null ? null : await slot.setPid(pid);
  if (pid !== null && set?.ok === true) return null;
  slot.release();
  const stop = await stopWithRetries(runner, session, clock);
  const why =
    pid === null
      ? `could not read the pid of the tmux server of session ${session.sessionId}`
      : `could not write the box slot: ${set?.ok === false ? set.error.detail : ""}`;
  return stop.ok
    ? { detail: why, stopped: true }
    : {
        detail: `${why}; the session is still running and holds no slot; run devd stop ${session.name}: ${describeSessionError(stop.error)}`,
        stopped: false,
      };
}

/** The runtime and handle of a row reserved for a start on another machine, until it answers. */
const REMOTE_RUNTIME = "remote";
const PENDING_HANDLE = "pending";
const PENDING_RUNTIME = PENDING_ROW_RUNTIME;

/** The waits before the second and third start call. */
const START_RETRY_WAITS_MS = [5000, 10_000];

type Started = Exclude<StartReply, { result: "failed" }>;

/** What one start call told HQ, by the delete rule. */
type Attempt =
  | { readonly kind: "started"; readonly reply: Started }
  | { readonly kind: "failed"; readonly detail: string }
  | { readonly kind: "uncertain"; readonly detail: string };

async function attemptStart(
  worker: WorkerClient,
  alias: string,
  request: StartRequest,
): Promise<Attempt> {
  let res: Awaited<ReturnType<WorkerClient["start"]>>;
  try {
    res = await worker.start(alias, request);
  } catch (e) {
    return { kind: "uncertain", detail: e instanceof Error ? e.message : String(e) };
  }
  if (!res.ok) {
    return res.error.kind === "not-run"
      ? {
          kind: "failed",
          detail: `could not reach ${alias}: ${res.error.detail}; nothing was started`,
        }
      : { kind: "uncertain", detail: res.error.detail };
  }
  if (res.value.result === "failed") return { kind: "failed", detail: res.value.reason };
  return validStartReceipt(request, res.value);
}

function validStartReceipt(
  request: Pick<StartReceiptRequest, "attempt" | "launch">,
  reply: Started,
): Attempt {
  if (reply.session_id !== request.attempt || reply.handle === PENDING_HANDLE)
    return { kind: "uncertain", detail: "worker did not confirm the exact launch attempt" };
  if (request.launch?.runner === "codex" && reply.native_session_id === undefined)
    return { kind: "uncertain", detail: "worker did not confirm the native Codex session ID" };
  return { kind: "started", reply };
}

async function lookupStartReceipt(
  worker: WorkerClient,
  alias: string,
  request: StartRequest,
): Promise<Started | null> {
  const { attempt, card, project, model, launch, verifier, tester, repos } = request;
  try {
    const read = await worker.startReceipt?.(alias, {
      attempt,
      card,
      project,
      model,
      launch,
      verifier,
      tester,
      repos,
    });
    if (!read?.ok || (read.value.result !== "started" && read.value.result !== "already-running"))
      return null;
    const checked = validStartReceipt(request, read.value);
    return checked.kind === "started" ? checked.reply : null;
  } catch {
    return null;
  }
}

/**
 * Every repo of a card of several repositories at the machine's own clone paths, the primary
 * first at the reserved clone; undefined for a card of one repo.
 */
function remoteRepos(
  pending: PendingRemote["pending"],
  req: SpawnRequest,
  machines: Config["machines"],
): { key: string; path: string }[] | undefined {
  if (req.repos === undefined || !severalRepos(req)) return undefined;
  const machine = machines?.[pending.alias];
  // The slot of the primary clone is the slot of every other repo of the card.
  const slot =
    machine === undefined
      ? 0
      : Math.max(
          0,
          slotClones(machine, req.repoKey ?? req.project ?? "").indexOf(pending.repoPath),
        );
  return req.repos.map((r, i) => ({
    key: r.key,
    path:
      i === 0
        ? pending.repoPath
        : machine === undefined
          ? ""
          : (slotClones(machine, r.key)[slot] ?? slotClones(machine, r.key)[0] ?? ""),
  }));
}

/** The one request every start call for this attempt sends, card text and brief included. */
async function startRequest(
  pending: PendingRemote["pending"],
  req: SpawnRequest,
  store: Store,
  repos?: { key: string; path: string }[],
): Promise<StartRequest> {
  const { verifier, tester } = choiceFields(pending.target);
  const brief = req.makeBrief === undefined ? req.brief : await req.makeBrief();
  const text = store.latestCardText(pending.target.card);
  return {
    attempt: pending.id,
    card: pending.target.card,
    project: req.project ?? "",
    ...(req.repoKey === undefined ? {} : { repo_key: req.repoKey }),
    repo_path: pending.repoPath,
    ...(repos === undefined ? {} : { repos }),
    ...(req.existingWorktree === undefined ? {} : { existing_worktree: req.existingWorktree }),
    ...(req.prompt === undefined ? {} : { prompt: req.prompt }),
    ...(pending.target.extraTools === undefined
      ? {}
      : { extra_tools: [...pending.target.extraTools] }),
    ...(pending.target.model === undefined ? {} : { model: pending.target.model }),
    verifier,
    tester,
    ...(req.verifierCheckout === undefined ? {} : { verifier_checkout: req.verifierCheckout }),
    // The legacy Claude identity is stored here but kept off the wire, so that request is unchanged.
    ...(pending.target.role === "engineer" &&
    pending.target.launch &&
    !isLegacyLaunch(pending.target.launch)
      ? { launch: pending.target.launch }
      : {}),
    brief: brief ?? "",
    machine_needs: machineNeedSpecs(store, pending.alias),
    card_text: {
      connection: text?.connection ?? "",
      title: text?.title ?? "",
      description: text?.description ?? "",
    },
  };
}

/** True when a session other than the reserved one runs in the reserved clone or a worktree in it. */
function usesClone(s: SessionRow, pending: PendingRemote["pending"]): boolean {
  if (s.session_id === pending.id || s.machine !== pending.alias) return false;
  const clone = pending.repoPath;
  if (s.clone_root !== undefined) return s.clone_root === clone;
  return s.cwd === clone || s.cwd.startsWith(`${clone}/`);
}

/**
 * Creates the clone of a slot on the worker when it is a clone devd owns and is not there yet.
 * Returns the clone error, or null when no clone was needed or it was made.
 */
async function makeSlotClone(
  alias: string,
  repo: { key: string | undefined; path: string },
  req: SpawnRequest,
  deps: SpawnDeps,
): Promise<string | null> {
  const machine = deps.machines?.[alias];
  const key = repo.key ?? req.project ?? "";
  if (deps.workerClone === undefined || machine === undefined || repo.path === "") return null;
  if (!isSlotClone(machine, key, repo.path)) return null;
  const made = await deps.workerClone({
    machine: alias,
    project: req.project ?? "",
    repoKey: key,
    path: repo.path,
  });
  return made.ok ? null : `could not create the clone ${repo.path} on ${alias}: ${made.error}`;
}

async function makeSlotClones(
  alias: string,
  repos: readonly { key: string | undefined; path: string }[],
  req: SpawnRequest,
  deps: SpawnDeps,
): Promise<string | null> {
  for (const repo of repos) {
    const made = await makeSlotClone(alias, repo, req, deps);
    recordCloneResult(alias, repo, req, deps, made);
    if (made !== null) return made;
  }
  return null;
}

/**
 * Records the clone result of one repo on the machine, so placement skips the pair for a while
 * after a failure. A success ends a hold that is on record; with none on record it writes nothing.
 */
function recordCloneResult(
  alias: string,
  repo: { key: string | undefined },
  req: SpawnRequest,
  deps: SpawnDeps,
  error: string | null,
): void {
  const project = repo.key ?? req.project ?? "";
  if (error !== null) {
    deps.store.appendEvent(CLONE_FAILED_EVENT, { machine: alias, project, error });
    return;
  }
  if (cloneFailuresOf(deps.store, project, deps.clock.now()).has(alias))
    deps.store.appendEvent(CLONE_READY_EVENT, { machine: alias, project });
}

/** The text that names what the worker lacks, or null when its setup holds for the project. */
async function setupWorker(
  pending: PendingRemote["pending"],
  req: SpawnRequest,
  deps: SpawnDeps,
  worker: WorkerClient,
): Promise<string | null> {
  const alternate = alternateLaunch(pending.target);
  if (alternate) {
    const login = await worker.login(pending.alias, undefined, alternate.runner);
    if (!login.ok)
      return `could not check ${alternate.runner} login on ${pending.alias}: ${login.error.detail}`;
    if (!login.value.logged_in)
      return `${alternate.runner} worker login is unavailable on ${pending.alias}`;
  }
  if (req.project == null) return null;
  const all = remoteRepos(pending, req, deps.machines) ?? [
    { key: req.repoKey, path: pending.repoPath },
  ];
  const made = await makeSlotClones(pending.alias, all, req, deps);
  if (made !== null) return made;
  if (deps.workerSetup === undefined) return null;
  for (const repo of all) {
    const at = { ...pending, repoPath: repo.path };
    const setup = await deps.workerSetup({
      machine: pending.alias,
      project: req.project,
      repoKey: repo.key,
      repoPath: repo.path === "" ? null : repo.path,
      cloneInUse: deps.store.liveSessions().some((s) => usesClone(s, at)),
    });
    if (!setup.ok) return setup.error;
  }
  return null;
}

/**
 * Starts the Engineer on its machine, with the lock released. The same request, with the
 * reserved row's id as its attempt, is sent up to 3 times while the outcome is unknown.
 * The row is deleted only when no call was uncertain and the answer is a failure; after an
 * uncertain call a later failure proves nothing, so the row stays and the spawn is
 * reported as unconfirmed. No other machine is tried.
 */
async function startRemote(
  pending: PendingRemote["pending"],
  req: SpawnRequest,
  deps: SpawnDeps,
): Promise<Result<Spawned, SpawnError>> {
  const lock = await remoteStartLock(deps, pending.id);
  if (!lock.ok) return err({ kind: "lock", detail: describeLockError(lock.error) });
  try {
    const row = deps.store.getSession(pending.id);
    if (row?.status !== "running" || row.handle !== PENDING_HANDLE)
      return err({ kind: "remote", detail: `session ${pending.id} no longer has a pending start` });
    return await startReservedRemote(pending, req, deps);
  } finally {
    lock.value.release();
  }
}

async function startReservedRemote(
  pending: PendingRemote["pending"],
  req: SpawnRequest,
  deps: SpawnDeps,
): Promise<Result<Spawned, SpawnError>> {
  const { store, worker } = deps;
  const { id, alias, target } = pending;
  if (worker === undefined) return err({ kind: "remote", detail: `no worker client for ${alias}` });
  const refused = await setupWorker(pending, req, deps, worker);
  if (refused !== null) return dropReservation(id, refused, deps);
  // The membership is stored before the worker starts: a refusal must not leave a session there.
  const repos = remoteRepos(pending, req, deps.machines);
  if (repos !== undefined) {
    const member = store.setCardRepos(
      target.card,
      repos.map((r) => ({ repo_key: r.key, clone_root: r.path })),
    );
    if (!member.ok)
      return dropReservation(id, `the card's repositories: ${member.error.kind}`, deps);
  }
  const request = await startRequest(pending, req, store, repos);
  if (req.verifierCheckout !== undefined) recordRemoteCheckouts(pending, req, repos, deps);
  const placement = {
    ...(repos === undefined ? {} : { repos }),
    ...(req.existingWorktree === undefined ? {} : { retainedClone: pending.repoPath }),
    ...(req.repo === null ? {} : { repo: req.repo }),
  };
  store.appendEvent("spawn.attempt-placement", { key: id, ...placement });
  return deliverRemoteStart(pending, placement, request, worker, deps);
}

/** Records where the worker will make a verifier's checkouts, so the tick can remove them later. */
function recordRemoteCheckouts(
  pending: PendingRemote["pending"],
  req: SpawnRequest,
  repos: { key: string; path: string }[] | undefined,
  deps: SpawnDeps,
): void {
  const checkout = req.verifierCheckout;
  if (checkout === undefined) return;
  const clones = checkoutClones(
    { ...req, cloneRoot: pending.repoPath, ...(repos === undefined ? {} : { repos }) },
    checkout,
  );
  if (!clones.ok) return;
  for (const c of clones.value)
    recordCheckout(deps.store, pending.target.card, pending.alias, checkout, {
      ...c,
      path: verifierCheckoutPath(c.clone, pending.target.card, checkout.suffix),
    });
}

/** Drops a reservation the worker refused. A refusal that lists the login flags the worker, so the next pass places the card elsewhere. */
function dropRefused(
  id: string,
  alias: string,
  detail: string,
  deps: SpawnDeps,
): Promise<Result<Spawned, SpawnError>> {
  if (lacksLogin(detail)) recordLogin(deps.store, alias, false);
  return dropReservation(id, detail, deps);
}

async function deliverRemoteStart(
  pending: PendingRemote["pending"],
  placement: RemoteStartPlacement,
  request: StartRequest,
  worker: WorkerClient,
  deps: SpawnDeps,
): Promise<Result<Spawned, SpawnError>> {
  const { store, clock } = deps;
  const { id, alias, target } = pending;
  let uncertain = false;
  let last = "";
  for (let call = 0; call <= START_RETRY_WAITS_MS.length; call++) {
    const wait = START_RETRY_WAITS_MS[call - 1];
    if (wait !== undefined) await clock.sleep(wait);
    const row = store.getSession(id);
    if (row?.status !== "running" || row.handle !== PENDING_HANDLE)
      return err({ kind: "remote", detail: `session ${id} no longer has a pending start` });
    const attempt = await attemptStart(worker, alias, request);
    if (attempt.kind === "started") {
      recordMachineChecks(store, alias, attempt.reply.machine_checks ?? []);
      return recordRemoteStart(id, alias, placement, attempt.reply, deps);
    }
    last = attempt.detail;
    if (attempt.kind === "uncertain") uncertain = true;
    else if (!uncertain) return dropRefused(id, alias, attempt.detail, deps);
    const receipt = await lookupStartReceipt(worker, alias, request);
    if (receipt !== null) return recordRemoteStart(id, alias, placement, receipt, deps);
  }
  store.appendEvent("spawn.unconfirmed", { session: id, machine: alias, card: target.card });
  return err({
    kind: "remote",
    detail: `could not confirm the start on ${alias} (session ${id}); it may be running there: ${last}`,
  });
}

const RemoteStartPlacement = z.object({
  repos: z.array(z.object({ key: z.string(), path: z.string() })).optional(),
  retainedClone: z.string().optional(),
  repo: z.string().optional(),
});
type RemoteStartPlacement = z.infer<typeof RemoteStartPlacement>;

/** The worktree rows of a remote start; for a card of several repositories, its repos too. */
function recordRemoteWorktrees(
  row: SessionRow,
  placement: RemoteStartPlacement,
  reply: Started,
  deps: Pick<SpawnDeps, "store" | "clock">,
): void {
  const { store, clock } = deps;
  const { machine, card_id: card } = row;
  const { repos, retainedClone } = placement;
  // A verifier works in its own checkouts: it adds no worktree row of the card.
  if (card === null || row.verifier === true) return;
  if (repos === undefined) {
    store.recordWorktree({
      card_id: card,
      machine,
      path: reply.cwd,
      branch: reply.branch,
      ...(retainedClone === undefined ? {} : { retained: true, clone_root: retainedClone }),
      created_at: clock.now(),
    });
    return;
  }
  // One row per worktree the worker made, each with the clone it came from.
  for (const w of reply.worktrees ?? []) {
    const clone = repos.find((r) => r.key === w.repo_key)?.path;
    store.recordWorktree({
      card_id: card,
      machine,
      path: w.path,
      branch: w.branch,
      repo_key: w.repo_key,
      ...(clone === undefined ? {} : { clone_root: clone }),
      created_at: clock.now(),
    });
  }
}

/** Fills in the reserved row from the worker's reply, with the worktree and card rows. */
function recordRemoteStart(
  id: string,
  alias: string,
  placement: RemoteStartPlacement,
  reply: Started,
  deps: Pick<SpawnDeps, "store" | "clock">,
): Result<Spawned, SpawnError> {
  const { store, clock } = deps;
  return store.atomically(() => {
    const row = store.getSession(id);
    if (
      row === null ||
      !isPendingRemoteStart(row) ||
      row.status !== "running" ||
      row.machine !== alias ||
      !store.fillSession(id, {
        handle: reply.handle,
        cwd: reply.cwd,
        secret_hash: reply.secret_hash,
      })
    )
      return err({ kind: "remote", detail: `the start on ${alias} no longer owns session ${id}` });
    if (row.launch_runner === "codex" && reply.native_session_id !== undefined)
      store.bindNativeSession(id, reply.native_session_id, reply.secret_hash);
    recordRemoteWorktrees(row, placement, reply, deps);
    if (placement.repo !== undefined && row.card_id !== null)
      stampClass(store, placement.repo, row.card_id, clock.now());
    return ok({ address: `${alias}/${reply.name}`, sessionId: id });
  });
}

/** Resolve one reservation that no launcher owns. Worker failure leaves the row pending. */
export async function reconcileRemoteStart(
  row: SessionRow,
  deps: Pick<SpawnDeps, "store" | "clock" | "lockDir">,
  read: NonNullable<WorkerClient["startReceipt"]>,
): Promise<void> {
  const id = row.session_id;
  const lock = await remoteStartLock(deps, id);
  if (!lock.ok) return;
  try {
    const current = deps.store.getSession(id);
    if (current === null || !isPendingRemoteStart(current) || current.status !== "running") return;
    const placement = RemoteStartPlacement.safeParse(
      deps.store.eventsWithKey("spawn.attempt-placement", id).at(-1)?.data,
    );
    const req = StartReceiptRequest.safeParse({
      attempt: id,
      card: current.card_id,
      project: current.project,
      model: current.launch_model,
      verifier: current.verifier,
      tester: current.tester,
      repos: placement.data?.repos,
      launch: remoteReceiptLaunch(current),
      retire_if_absent: true,
    });
    if (!req.success) return;
    const result = await read(current.machine, req.data, 5_000);
    if (!result.ok || result.value.result === "failed" || result.value.session_id !== id) return;
    if (result.value.result === "retired") {
      deps.store.atomically(() => {
        const latest = deps.store.getSession(id);
        if (latest !== null && latest.status === "running" && isPendingRemoteStart(latest))
          deps.store.recordSessionExit(id, null);
      });
    } else if (result.value.result !== "unknown") {
      const checked = validStartReceipt(req.data, result.value);
      if (checked.kind === "started") {
        const recovered =
          placement.data ?? legacyRemotePlacement(deps.store, current, checked.reply);
        if (recovered !== null)
          recordRemoteStart(id, current.machine, recovered, checked.reply, deps);
      }
    }
  } finally {
    lock.value.release();
  }
}

/** The original placement is absent for attempts made by an older coordinator. */
function legacyRemotePlacement(
  store: Store,
  row: SessionRow,
  reply: Started,
): RemoteStartPlacement | null {
  if (row.card_id === null) return null;
  const keys = store.cardRepos(row.card_id);
  if (keys.length <= 1 && reply.worktrees === undefined)
    return reply.retained_clone_root === undefined
      ? {}
      : { retainedClone: reply.retained_clone_root };
  const repos = keys.flatMap((key) => {
    const clone = reply.worktrees?.find((tree) => tree.repo_key === key)?.clone_root;
    return clone === undefined ? [] : [{ key, path: clone }];
  });
  return keys.length > 1 && reply.worktrees?.length === keys.length && repos.length === keys.length
    ? { repos }
    : null;
}

function remoteReceiptLaunch(row: SessionRow): StartReceiptRequest["launch"] {
  if (row.launch_runner === undefined || row.launch_provider === undefined) return undefined;
  const launch = { runner: row.launch_runner, provider: row.launch_provider };
  return isLegacyLaunch(launch) ? undefined : launch;
}

/** Removes the reserved row of a start that is known not to have begun. */
async function dropReservation(
  id: string,
  detail: string,
  deps: SpawnDeps,
): Promise<Result<Spawned, SpawnError>> {
  const lock = await sessionsLock(deps);
  if (!lock.ok)
    return err({
      kind: "lock",
      detail: `${lock.error}; the reserved session ${id} stays until it can be removed`,
    });
  try {
    deps.store.deleteSession(id);
  } finally {
    lock.value.release();
  }
  return err({ kind: "remote", detail });
}
