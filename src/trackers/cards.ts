import { z } from "zod";
import {
  type CriterionRecord,
  describeCriteriaError,
  draftRecords,
  readCriteria,
} from "../core/card-criteria.ts";
import { bareIdCompat } from "../core/card-namespaces.ts";
import { noCriteriaRefusal } from "../core/card-sections.ts";
import {
  DEFAULT_STAGE_NAMES,
  type ObservedStage,
  type StageNames,
  stageOfName,
} from "../core/card-stage.ts";
import type { Clock } from "../core/clock.ts";
import {
  apiKeyEnvOf,
  type Config,
  type Connection,
  devdHome,
  type Owns,
  teamOf,
  trackerProjectSet,
} from "../core/config.ts";
import { recordEditBacklog } from "../core/edit-restore.ts";
import { cardKey, DevdState, LinearId, parseCardKey, trackerId, trackerIdOf } from "../core/ids.ts";
import type { Logger } from "../core/log.ts";
import { openRepairs } from "../core/repair-records.ts";
import { assertNever, err, ok, type Result } from "../core/result.ts";
import type { Store, WrittenStage } from "../core/store.ts";
import { outsideDone } from "../flow/acceptance.ts";
import { verifierCriteria } from "../pmv/report.ts";
import { appValues, createCredential } from "./app-token.ts";
import { filePrefix } from "./file.ts";
import { type KeyConfig, ON_WORKER, pollEnvPath, readsPollEnvRole, trackerKey } from "./key.ts";
import {
  orderReady,
  pinnedStart,
  type Rankable,
  type RankKey,
  repairFirst,
  startOrder,
} from "./rank.ts";
import { itemOf, resolvedCreationRefusal } from "./scope.ts";
import {
  type CardProject,
  type Credential,
  describeTrackerError,
  isClosedType,
  keyCredential,
  type PriorityLevel,
  type Tracker,
  type TrackerBlocked,
  type TrackerBlocker,
  type TrackerCard,
  type TrackerCardDetail,
  type TrackerError,
  type TrackerFactory,
  type TrackerState,
  unknownMilestoneDetail,
} from "./tracker.ts";

/** The states `devd card move` accepts: the four devd states and the two board states. */
export const MoveState = z.enum(["backlog", "todo", ...DevdState.options]);
export type MoveState = z.infer<typeof MoveState>;

export type CardError =
  | { readonly kind: "not-landed"; readonly id: string }
  | { readonly kind: "no-project"; readonly projects: readonly string[] }
  | { readonly kind: "unknown-project"; readonly project: string }
  | { readonly kind: "no-connection"; readonly project: string }
  | {
      readonly kind: "missing-api-key";
      readonly connection: string;
      readonly env: string;
      /** The file a TL command also looked in. */
      readonly file?: string;
    }
  | {
      readonly kind: "unknown-state";
      readonly connection: string;
      readonly name: string;
      /** The team whose states were searched, when a card's own team was. */
      readonly team?: string;
      /** Set when the missing state is the backlog, which is not a devd state. */
      readonly backlog?: boolean;
    }
  | { readonly kind: "key-file"; readonly detail: string }
  | { readonly kind: "no-card-text"; readonly card: string }
  /** This host is a worker (its config names `hq`): it holds no tracker key. */
  | { readonly kind: "on-worker" }
  | { readonly kind: "refused"; readonly detail: string }
  | { readonly kind: "tracker"; readonly connection: string; readonly error: TrackerError };

export function describeCardError(error: CardError): string {
  switch (error.kind) {
    case "no-project":
      return `choose a project with --project (one of: ${error.projects.join(", ") || "none"})`;
    case "unknown-project":
      return `no project named "${error.project}" in the config`;
    case "no-connection":
      return `project "${error.project}" has no tracker connection`;
    case "missing-api-key":
      return error.file === undefined
        ? `connection "${error.connection}": the API key variable ${error.env} is not set`
        : `connection "${error.connection}": the API key variable ${error.env} is not set (looked in the environment and ${error.file})`;
    case "unknown-state":
      return `connection "${error.connection}": the team has no state named "${error.name}"${error.team === undefined ? "" : ` (team ${error.team})`}${error.backlog === true ? " (the backlog state)" : ""}`;
    case "not-landed":
      return `${error.id} has not landed; no closeout posted`;
    case "key-file":
      return error.detail;
    case "no-card-text":
      return `no card text saved for ${error.card}; ask the TL`;
    case "on-worker":
      return ON_WORKER;
    case "refused":
      return error.detail;
    case "tracker":
      return `connection "${error.connection}": ${describeTrackerError(error.error)}`;
    default:
      return assertNever(error);
  }
}

/** Errors in the user's setup, as opposed to a tracker that failed. */
export function isSetupError(error: CardError): boolean {
  return (
    error.kind === "no-project" ||
    error.kind === "unknown-project" ||
    error.kind === "no-connection" ||
    error.kind === "missing-api-key" ||
    error.kind === "key-file"
  );
}

/** Where new cards go, from the project's `card_*` settings. */
type CardTarget = {
  readonly team?: string;
  readonly project?: string;
  readonly parentRequired?: boolean;
  readonly parentDefault?: string;
};

export type OpenConnection = {
  readonly name: string;
  /** The project's `card_*` settings; absent when it sets none. */
  readonly cardTarget?: CardTarget;
  /** The selected devd project's name; its pin list is keyed by it. */
  readonly devdProject?: string;
  readonly connection: Connection;
  /** The name of the tracker project that holds the selected devd project's cards. */
  readonly project?: string;
  /** The tracker projects the devd project reads and writes (ids or names); unset: no limit. */
  readonly projectSet?: readonly string[];
  /** The exact name of the project's current milestone, when the config names one. */
  readonly currentMilestone?: string;
  /** The sort keys of the pick order, from `rank.keys`; unset: the default order. */
  readonly rankKeys?: readonly RankKey[];
  /**
   * The project's milestone list from the store, set by `withMilestoneList`: the one milestone
   * limit for starts. Unset or empty: no limit.
   */
  readonly milestoneList?: readonly string[];
  /**
   * The open repair cards of the project (by tracker id and by key), from the store: they come
   * first in every pick order, and neither the milestone list nor the focus refuses them.
   */
  readonly repairCards?: ReadonlySet<string>;
  /** The step epics of the owner focus, earliest step first, from `focus_epic`. */
  readonly focusEpics?: readonly string[];
  /** The focus steps of the pass that listed the ready cards; the claim check reads them. */
  readonly focusSteps?: FocusSteps;
  /** The ready cards outside the focus that this pass may start as a fallback pick; the claim check reads them. */
  readonly focusFallback?: ReadonlySet<string>;
  readonly tracker: Tracker;
  /** The project's scope: the items devd may change. Unset: none. */
  readonly owns?: Owns;
  /** Removes the API key from text that came back from the tracker. */
  readonly redact: (text: string) => string;
};

/** The current step and the one after it, among the listed step epics. */
export type FocusSteps = { readonly current?: string; readonly next?: string };

/**
 * The steps of the owner focus. `current` is the first listed epic that has an open card
 * whose `parent` is that epic; `next` is the listed epic after it. An epic with no open child is
 * done. `openCards` are the open cards the pass already read. With every epic done, neither is set.
 */
export function focusSteps(
  open: Pick<OpenConnection, "focusEpics">,
  openCards: readonly Pick<TrackerCard, "parent">[],
): FocusSteps {
  const epics = open.focusEpics ?? [];
  const parents = new Set<string | undefined>(openCards.map((c) => c.parent));
  const at = epics.findIndex((e) => parents.has(e));
  if (at < 0) return {};
  const current = epics[at];
  const next = epics[at + 1];
  return {
    ...(current === undefined ? {} : { current }),
    ...(next === undefined ? {} : { next }),
  };
}

/** A card of the next step takes a slot only with no open blocker. */
type FocusCard = Pick<TrackerCard, "id" | "parent" | "milestone"> &
  Partial<Pick<TrackerCard, "blockedBy" | "blockersComplete">>;

/**
 * Why a card is outside the owner focus, or null when it is inside. An epic focus holds the
 * children of the current step, and the children of the next step that have no open blocker.
 * It never holds an epic. A milestone focus applies with the `started` rank key. With no
 * `steps`, a child of any listed epic is inside.
 */
export const focusSet = (
  open: Pick<OpenConnection, "focusEpics" | "milestoneList" | "rankKeys">,
): boolean =>
  open.focusEpics !== undefined ||
  (open.rankKeys?.includes("started") === true && (open.milestoneList ?? []).length > 0);

/** The refusal of a card by the step list; null when the card may start. */
function stepRefusal(
  epics: readonly string[],
  card: FocusCard,
  steps: FocusSteps | undefined,
): string | null {
  const own = card.parent;
  if (epics.includes(card.id) || own === undefined || !epics.includes(own))
    return `not in a focus step (${epics.join(", ")})`;
  if (steps === undefined || own === steps.current) return null;
  if (steps.current === undefined) return `every focus step is done (${epics.join(", ")})`;
  if (own !== steps.next)
    return `in step ${own}, a later step than the current step ${steps.current}`;
  const left = (card.blockedBy ?? []).find((b) => !b.done);
  if (left !== undefined)
    return `in the next step ${own} with open blocker ${left.id}; current step is ${steps.current}`;
  return card.blockersComplete === false
    ? `in the next step ${own} with blockers not fully read; current step is ${steps.current}`
    : null;
}

export function focusRefusal(
  open: Pick<OpenConnection, "focusEpics" | "milestoneList" | "rankKeys" | "repairCards">,
  card: FocusCard,
  steps?: FocusSteps,
): string | null {
  // The repair card of a red main is inside every focus.
  if (open.repairCards?.has(card.id) === true) return null;
  if (open.focusEpics !== undefined) return stepRefusal(open.focusEpics, card, steps);
  const list = open.milestoneList ?? [];
  if (open.rankKeys?.includes("started") === true && list.length > 0)
    return list.some((m) => milestoneMatches(card.milestone, m))
      ? null
      : `not in the milestone list (${list.join(", ")})`;
  return null;
}

/** The open repair cards of the devd project, by tracker id and by key. */
export function repairCardsOf(
  store: Store,
  open: Pick<OpenConnection, "devdProject" | "connection" | "name">,
): ReadonlySet<string> {
  const found = new Set<string>();
  // A repair card exists for an open incident: with none open, no event is read.
  if (open.devdProject === undefined || store.openBaseRed().length === 0) return found;
  for (const r of openRepairs(store, open.devdProject)) {
    const id = trackerIdOf(r.card);
    found.add(id).add(keyIn(open, id));
  }
  return found;
}

/** The connection with the open repair cards of the project set: `focusRefusal` and the order read them. */
export function withRepairCards(store: Store, open: OpenConnection): OpenConnection {
  const repairCards = repairCardsOf(store, open);
  return repairCards.size === 0 ? open : { ...open, repairCards };
}

/**
 * The connection with the store's milestone list set (the one limit that `focusRefusal` reads)
 * and the project's open repair cards.
 */
export function withMilestoneList(store: Store, open: OpenConnection): OpenConnection {
  return withRepairCards(store, { ...open, milestoneList: milestoneSetOf(store, open) });
}

/** True when the milestone list limits starts and the card's milestone is not in it. */
function outsideMilestoneList(
  open: Pick<OpenConnection, "focusEpics" | "milestoneList" | "repairCards">,
  card: Pick<TrackerCard, "id" | "milestone">,
): boolean {
  const list = open.milestoneList ?? [];
  return (
    open.focusEpics === undefined &&
    open.repairCards?.has(card.id) !== true &&
    list.length > 0 &&
    !list.some((m) => milestoneMatches(card.milestone, m))
  );
}

/** True when the card starts as a pull-ahead from the next step. */
export const isPullAhead = (card: Pick<TrackerCard, "parent">, steps: FocusSteps): boolean =>
  steps.next !== undefined && card.parent === steps.next;

/** The pick reason of a pull-ahead start. */
export const pullAheadReason = (steps: FocusSteps): string =>
  `pull-ahead from ${steps.next} while ${steps.current} has no startable card`;

/** Puts every card of the current step before every card of the next step; the rest keep order. */
function currentFirst<T extends Pick<TrackerCard, "parent">>(
  open: Pick<OpenConnection, "focusEpics">,
  steps: FocusSteps,
  cards: readonly T[],
): T[] {
  if (open.focusEpics === undefined || steps.next === undefined) return [...cards];
  const later = (c: T) => (c.parent === steps.next ? 1 : 0);
  return cards
    .map((c, i) => ({ c, i }))
    .sort((x, y) => later(x.c) - later(y.c) || x.i - y.i)
    .map((x) => x.c);
}

export function selectProject(
  config: Config,
  project: string | undefined,
): Result<string, CardError> {
  const projects = config.projects ?? {};
  if (project !== undefined) {
    return Object.hasOwn(projects, project)
      ? ok(project)
      : err({ kind: "unknown-project", project });
  }
  const withConnection = Object.keys(projects).filter((p) => projects[p]?.connection !== undefined);
  const only = withConnection[0];
  return withConnection.length === 1 && only !== undefined
    ? ok(only)
    : err({ kind: "no-project", projects: withConnection });
}

/** The connection a project uses: its name and config. Needs no API key. */
export type ConnectionConfig = {
  readonly name: string;
  readonly cardTarget?: CardTarget;
  /** The selected devd project's name; its pin list is keyed by it. */
  readonly devdProject?: string;
  readonly connection: Connection;
  /** The name of the tracker project that holds the selected devd project's cards. */
  readonly project?: string;
  /** The tracker projects the devd project reads and writes (ids or names); unset: no limit. */
  readonly projectSet?: readonly string[];
  /** The exact name of the project's current milestone, when the config names one. */
  readonly currentMilestone?: string;
  readonly focusEpics?: readonly string[];
  /** Which cards of the tracker project belong to the devd project; unset: all of them. */
  readonly owns?: Owns;
};

/**
 * The connection with the project's scope merged in, and for Linear its team list. `owns` limits
 * what devd changes, not what it reads.
 */
function withProjectReads(
  connection: Connection,
  teams: readonly string[] | undefined,
  owns: Owns | undefined,
): Connection {
  const scoped = owns === undefined ? connection : { ...connection, owns };
  if (scoped.kind !== "linear") return scoped;
  return { ...scoped, ...(teams === undefined ? {} : { teams }) };
}

/** The step epics of a `focus_epic` value: one id is a list of one. */
const focusEpicsOf = (
  value: string | readonly string[] | undefined,
): readonly string[] | undefined => (typeof value === "string" ? [value] : value);

/**
 * The teams every tracker of a Linear connection reads: the union of the teams of each project
 * that uses it (its `teams`, else the connection's own team). Undefined when no project lists
 * teams, so the connection keeps its own team. One scope, whoever opens the connection first.
 */
export function connectionTeams(config: Config, name: string): readonly string[] | undefined {
  const connection = config.connections?.[name];
  if (connection?.kind !== "linear") return undefined;
  const users = Object.values(config.projects ?? {}).filter((p) => p.connection === name);
  if (!users.some((p) => p.teams !== undefined)) return undefined;
  return [...new Set(users.flatMap((p) => p.teams ?? [connection.team]))];
}

export function selectConnection(
  config: Config,
  project: string | undefined,
): Result<ConnectionConfig, CardError> {
  const selected = selectProject(config, project);
  if (!selected.ok) return selected;
  const name = config.projects?.[selected.value]?.connection;
  if (name === undefined) return err({ kind: "no-connection", project: selected.value });
  const connection = config.connections?.[name];
  // The config loader already refuses a project that names an unknown connection.
  if (connection === undefined) return err({ kind: "no-connection", project: selected.value });
  const current = config.projects?.[selected.value]?.current_milestone;
  const focusEpics = focusEpicsOf(config.projects?.[selected.value]?.focus_epic);
  const own = config.projects?.[selected.value];
  const teams = connectionTeams(config, name);
  const cardTarget: CardTarget = {
    ...(own?.card_team === undefined ? {} : { team: own.card_team }),
    ...(own?.card_project === undefined ? {} : { project: own.card_project }),
    ...(own?.card_parent_required === undefined
      ? {}
      : { parentRequired: own.card_parent_required }),
    ...(own?.card_parent_default === undefined ? {} : { parentDefault: own.card_parent_default }),
  };
  const owns = own?.owns;
  const projectSet = trackerProjectSet(own);
  return ok({
    ...(owns === undefined ? {} : { owns }),
    ...(projectSet === undefined ? {} : { projectSet }),
    ...(Object.keys(cardTarget).length === 0 ? {} : { cardTarget }),
    ...(focusEpics === undefined ? {} : { focusEpics }),
    name,
    devdProject: selected.value,
    connection: withProjectReads(connection, teams, owns),
    project: config.projects?.[selected.value]?.tracker_project ?? selected.value,
    ...(current === undefined ? {} : { currentMilestone: current }),
  });
}

/** The tracker of a named connection, built with `apiKey`. It reads no key itself. */
function withKey(
  {
    name,
    connection,
    project,
    projectSet,
    currentMilestone,
    devdProject,
    focusEpics,
    cardTarget,
    owns,
  }: ConnectionConfig,
  credential: Credential,
  factory: TrackerFactory,
): OpenConnection {
  return {
    name,
    ...(cardTarget === undefined ? {} : { cardTarget }),
    ...(devdProject === undefined ? {} : { devdProject }),
    connection,
    ...(project === undefined ? {} : { project }),
    ...(projectSet === undefined ? {} : { projectSet }),
    ...(currentMilestone === undefined ? {} : { currentMilestone }),
    ...(focusEpics === undefined ? {} : { focusEpics }),
    ...(owns === undefined ? {} : { owns }),
    tracker: factory(name, connection, credential),
    redact: (text) => credential.secrets().reduce((t, s) => t.replaceAll(s, "[redacted]"), text),
  };
}

/** The holder for a key just read: the app values of the connection (see `appValues`) join it. */
function holderFor(
  config: KeyConfig,
  selected: ConnectionConfig,
  apiKey: string,
  env: EnvMap,
  home: string,
): Credential {
  return createCredential({
    connection: selected.name,
    apiKey,
    app: appValues(config, selected.connection, env, home),
    home,
  });
}

/**
 * Builds the tracker of a named connection, with its key from `env` (see `trackerKey`). A
 * connection whose key variable is unset or empty is refused here, before the tracker
 * exists, so no request is ever made without a key. On a worker it is `on-worker`.
 */
export function buildConnection(
  config: KeyConfig,
  selected: ConnectionConfig,
  env: Readonly<Record<string, string | undefined>>,
  factory: TrackerFactory,
  home: string = devdHome(env),
): Result<OpenConnection, CardError> {
  // A file connection holds no key and sends no request to Linear.
  if (selected.connection.kind === "file") return ok(withKey(selected, keyCredential(""), factory));
  const key = trackerKey(config, selected.connection.api_key_env, { kind: "env", env });
  if (!key.ok) return key;
  if (key.value.value === null) {
    return err({
      kind: "missing-api-key",
      connection: selected.name,
      env: selected.connection.api_key_env,
    });
  }
  return ok(withKey(selected, holderFor(config, selected, key.value.value, env, home), factory));
}

/** Finds the project's connection and builds its tracker (see `buildConnection`). */
export function openConnection(
  config: Config,
  project: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  factory: TrackerFactory,
  home?: string,
): Result<OpenConnection, CardError> {
  const selected = selectConnection(config, project);
  if (!selected.ok) return selected;
  const built = buildConnection(config, selected.value, env, factory, home);
  const keys = config.rank?.keys;
  return built.ok && keys !== undefined ? ok({ ...built.value, rankKeys: keys }) : built;
}

type EnvMap = Readonly<Record<string, string | undefined>>;

/** `env` plus `name` when the key reader found it outside `env`; `env` itself otherwise. */
function withPollKey(
  config: Config,
  env: EnvMap,
  name: string,
  home: string,
  readFile: ((path: string) => string) | undefined,
  verifier?: true,
): EnvMap {
  const key = trackerKey(
    config,
    name,
    verifier === true
      ? { kind: "env-or-poll", env, home, verifier }
      : { kind: "env-or-poll", env, home },
    readFile,
  );
  return key.ok && key.value.from === "poll" && key.value.value !== null
    ? { ...env, [name]: key.value.value }
    : env;
}

/**
 * For a TL or an EM session only: `env` plus the project's API key variable, read from
 * `<home>/poll.env` when the environment does not hold it. The key never enters a
 * session environment, so its own devd commands read it here when they run. Any
 * other role, and any role on a worker, gets `env` back unchanged. Only that one variable
 * is ever added.
 */
export function tlConnectionEnv(
  config: Config,
  project: string | undefined,
  env: EnvMap,
  home: string,
  readFile?: (path: string) => string,
  verifier?: true,
): EnvMap {
  const selected = selectConnection(config, project);
  if (!selected.ok) return env;
  const name = apiKeyEnvOf(selected.value.connection);
  return name === null ? env : withPollKey(config, env, name, home, readFile, verifier);
}

/**
 * Like `tlConnectionEnv`, for the connection named `connection`: a TL or an EM gets that
 * connection's `api_key_env` variable from `<home>/poll.env` when `env` lacks it. Any
 * other role, an unknown connection, or a worker gets `env` back unchanged.
 */
export function tlConnectionEnvFor(
  config: Config,
  connection: string,
  env: EnvMap,
  home: string,
  readFile?: (path: string) => string,
): EnvMap {
  const named = config.connections?.[connection];
  const name = apiKeyEnvOf(named);
  if (named === undefined || name === null) return env;
  return withPollKey(config, env, name, home, readFile);
}

/**
 * The connection of the project, with the key read for a closeout (`key-file`, see
 * `trackerKey`). For devd on HQ only: it writes to the tracker for a card that has landed.
 * The environment is not read.
 */
export function openKeyFileConnection(
  config: Config,
  project: string | undefined,
  home: string,
  factory: TrackerFactory,
  readFile?: (path: string) => string,
  env: EnvMap = {},
): Result<OpenConnection, CardError> {
  const selected = selectConnection(config, project);
  if (!selected.ok) return selected;
  if (selected.value.connection.kind === "file") {
    return ok(withKey(selected.value, keyCredential(""), factory));
  }
  const name = selected.value.connection.api_key_env;
  const key = trackerKey(config, name, { kind: "key-file", home }, readFile);
  if (!key.ok) return key;
  if (key.value.value === null)
    return err({ kind: "missing-api-key", connection: selected.value.name, env: name });
  // The key file holds only the API key; the app values come from the env and poll.env.
  return ok(
    withKey(selected.value, holderFor(config, selected.value, key.value.value, env, home), factory),
  );
}

/**
 * `openConnection` for the commands a TL runs: a TL finds its key in the poll env
 * file (see `tlConnectionEnv`). A refusal then also names that file.
 */
export function openTlConnection(
  config: Config,
  project: string | undefined,
  env: EnvMap,
  home: string,
  factory: TrackerFactory,
  verifier?: true,
): Result<OpenConnection, CardError> {
  const keyed = tlConnectionEnv(config, project, env, home, undefined, verifier);
  const read = (name: string) =>
    trackerKey(
      config,
      name,
      verifier === true
        ? { kind: "env-or-poll", env, home, verifier }
        : { kind: "env-or-poll", env, home },
    );
  // The file is read again when a call fails to authenticate (see `KeyOrigin`).
  let latest: string | null = null;
  const rereading: TrackerFactory = (name, connection, credential) => {
    const keyName = apiKeyEnvOf(connection);
    const first = keyName === null ? null : read(keyName);
    return factory(name, connection, credential, {
      ...(first?.ok === true && first.value.from !== null ? { from: first.value.from } : {}),
      reread: () => {
        const now = keyName === null ? null : read(keyName);
        latest = now?.ok === true ? now.value.value : null;
        return latest;
      },
    });
  };
  const open0 = openConnection(config, project, keyed, rereading, home);
  const open = open0.ok
    ? ok({
        ...open0.value,
        redact: (text: string) => {
          const once = open0.value.redact(text);
          return latest === null ? once : once.replaceAll(latest, "[redacted]");
        },
      })
    : open0;
  const readsPollEnv = readsPollEnvRole(env) || verifier === true;
  if (open.ok || open.error.kind !== "missing-api-key" || !readsPollEnv) return open;
  return err({ ...open.error, file: pollEnvPath(home) });
}

/**
 * A connection inside a devd session: the config, and no tracker. The session holds no
 * key, so the card text comes from the store and a stage change is stored, not sent (see stage.ts).
 */
type KeylessConnection = ConnectionConfig & { readonly keyless: true };
export type CardAccess = OpenConnection | KeylessConnection;

/**
 * With the key set, the tracker connection. Without it, or on a worker, inside a session
 * (DEVD_SESSION_ID set), the keyless connection. Without it elsewhere, the usual refusal.
 */
export function openCardAccess(
  config: Config,
  project: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  factory: TrackerFactory,
): Result<CardAccess, CardError> {
  const selected = selectConnection(config, project);
  if (!selected.ok) return selected;
  const open = buildConnection(config, selected.value, env, factory);
  if (open.ok) return open;
  // A worker never holds a key, and a session may not: both read the card text from the store.
  const inSession = (env.DEVD_SESSION_ID ?? "") !== "";
  const keyless =
    open.error.kind === "on-worker" || (open.error.kind === "missing-api-key" && inSession);
  return keyless ? ok({ ...selected.value, keyless: true }) : open;
}

/**
 * The key devd stores a card of this connection under. A key passes as it is; a tracker id
 * that cannot form a key (no `TEAM-123` shape) stays as it is.
 */
export function keyIn(open: Pick<OpenConnection, "connection" | "name">, id: string): string {
  if (bareIdCompat() || parseCardKey(id) !== null || !LinearId.safeParse(id).success) return id;
  const { connection, name } = open;
  return cardKey(connection.kind === "linear" ? connection.workspace : `file-${name}`, id);
}

/** A card as devd shows it: the tracker's fields, tagged with the connection. `id` is its key. */
export type CardView = {
  readonly connection: string;
  readonly id: string;
  readonly title: string;
  readonly state: string;
  readonly state_id: string;
  readonly url: string;
  readonly milestone: string | null;
  readonly project: string | null;
  readonly created_at: number;
  /** When the card last entered a started state; absent when the tracker did not say. */
  readonly state_since?: number;
  readonly kind: "bug" | "feature" | null;
  readonly milestone_order: number | null;
  /** Linear's number: 1 Urgent to 4 Low, 0 none. */
  readonly priority: number;
  readonly blocks: readonly TrackerBlocked[];
};

/** A card of the ready list: it also carries its place in the tracker's order. */
type ReadyCardView = CardView & {
  readonly rank: number;
  /** The ids of the blockers that are not done. Empty for every ready card. */
  readonly open_blockers: readonly string[];
};

export function trackerError(
  open: Pick<OpenConnection, "name" | "redact">,
  error: TrackerError,
): CardError {
  const clean: TrackerError =
    error.kind === "not-found" ? error : { ...error, detail: open.redact(error.detail) };
  return { kind: "tracker", connection: open.name, error: clean };
}

/**
 * The project's current milestone name: the config's, else the first open one the tracker
 * returns; null when there is none. The stuck-milestone check and `card create` share it.
 */
export async function resolveCurrentMilestone(
  open: OpenConnection,
  store?: Store,
): Promise<Result<string | null, CardError>> {
  const first = store === undefined ? undefined : milestoneSetOf(store, open)[0];
  if (first !== undefined) return ok(first);
  if (open.currentMilestone !== undefined) return ok(open.currentMilestone);
  const projects = await open.tracker.projects();
  if (!projects.ok) return err(trackerError(open, projects.error));
  const found = projects.value.find((p) => p.name === open.project);
  if (found === undefined) return ok(null);
  const milestones = await open.tracker.openMilestones(found.id);
  if (!milestones.ok) return err(trackerError(open, milestones.error));
  return ok(milestones.value[0]?.name ?? null);
}

/**
 * True when a card's milestone is `text`, or starts with `text` and a space, or `text`, a dot
 * and a space: the rule of `devd card list --milestone`.
 */
export const milestoneMatches = (milestone: string | null, text: string): boolean =>
  milestone !== null &&
  (milestone === text || milestone.startsWith(`${text} `) || milestone.startsWith(`${text}. `));

/** The milestones the project works, first is highest; empty means no limit. */
export function milestoneSetOf(store: Store, open: OpenConnection): string[] {
  return open.devdProject === undefined
    ? []
    : store.milestoneSet(open.devdProject, open.currentMilestone);
}

/**
 * The one filter of the automatic picks: with a milestone set, drops each card whose milestone
 * is not in it (a card with none too) and puts the cards of earlier milestones first. An empty
 * set keeps every card in its order.
 */
function keepInSet<T extends { readonly id: string; readonly milestone: string | null }>(
  store: Store,
  open: OpenConnection,
  cards: readonly T[],
): T[] {
  const set = milestoneSetOf(store, open);
  // An epic focus replaces the milestone set as the owner focus.
  if (set.length === 0 || open.focusEpics !== undefined) return [...cards];
  // The repair card of a red main is kept whatever its milestone, and comes first.
  const repairs = repairCardsOf(store, open);
  const place = (c: T): number =>
    repairs.has(c.id) ? -1 : set.findIndex((m) => milestoneMatches(c.milestone, m));
  return cards
    .map((c) => ({ c, at: place(c) }))
    .filter((x) => x.at >= 0 || repairs.has(x.c.id))
    .sort((a, b) => a.at - b.at)
    .map((x) => x.c);
}

/**
 * Checks that the tracker has a milestone of this name in the project, with the error text
 * of `card set-milestone` when it has not. A failed lookup is an error too. When `fromSet`,
 * a name that is only a `--milestone` prefix of a tracker name is accepted, and the full
 * tracker name is returned.
 */
export async function checkMilestoneExists(
  open: OpenConnection,
  project: string,
  name: string,
  fromSet = false,
): Promise<Result<string, CardError>> {
  const projects = await open.tracker.projects();
  if (!projects.ok) return err(trackerError(open, projects.error));
  const found = projects.value.find((p) => p.name === project);
  const all = found === undefined ? null : await open.tracker.milestones(found.id);
  if (all !== null && !all.ok) return err(trackerError(open, all.error));
  const names = all === null ? [] : all.value.map((m) => m.name);
  const full = names.includes(name)
    ? name
    : fromSet
      ? names.find((n) => milestoneMatches(n, name))
      : undefined;
  return full !== undefined
    ? ok(full)
    : err(
        trackerError(open, { kind: "bad-response", detail: unknownMilestoneDetail(name, names) }),
      );
}

/** The names a connection gives the stages; a name the config leaves out is the usual one. */
function stageNamesOf(open: Pick<OpenConnection, "connection">): StageNames {
  return { ...DEFAULT_STAGE_NAMES, ...open.connection.states };
}

/** The stage a tracker state shows for a connection. */
export function observedOf(
  open: Pick<OpenConnection, "connection">,
  state: { readonly name: string; readonly type?: string | undefined },
): ObservedStage {
  const named = stageOfName(state.name, stageNamesOf(open));
  // A closed state of the canceled type (for example Duplicate) is a cancel whatever its name.
  return named === "other" && state.type === "canceled" ? "canceled" : named;
}

let cardWriteLogger: Logger | undefined;

/** Sets where each card cache write is logged (`devd poll` calls it). */
export function setCardWriteLogger(logger: Logger | undefined): void {
  cardWriteLogger = logger;
}

type FieldChange = {
  readonly field: "title" | "state_id" | "state_name" | "url" | "item" | "stage";
  readonly before: string | null;
  readonly after: string | null;
};

/**
 * True when `observeCardStage` of this stage would change nothing: the stored read shows the
 * same stage, no drift is to be counted or cleared, and no cancel or move of a person applies.
 */
function observationUnchanged(
  row: ReturnType<Store["cardTrackerRow"]>,
  observed: ObservedStage,
): boolean {
  if (row === null || row.observed_stage !== observed) return false;
  const written = row.written_stage;
  if (observed === "canceled" && written !== "canceled") return false;
  if (written === null || written === observed) return row.drift === 0;
  // A drift already counted for this stage; a person's move between todo and backlog may apply.
  return row.drift > 0 && observed !== "todo" && observed !== "backlog";
}

const TRACKER_FIELDS: readonly ("title" | "state_id" | "state_name" | "url" | "item")[] = [
  "title",
  "state_id",
  "state_name",
  "url",
  "item",
];

/** What the scope rule reads of a card, as JSON: kept beside the cached card for the readers. */
function itemJson(card: TrackerCard, held: number | null = null): string {
  const at = versionOf(card.updatedAt) ?? held;
  return JSON.stringify(at === null ? itemOf(card) : { ...itemOf(card), updatedAt: at });
}

/** The version of a read: its update time, or null when the tracker gave none. */
function versionOf(at: unknown): number | null {
  return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : null;
}

/** The update time a cached row holds in its item; null when it holds none. */
function cachedVersion(item: string | null | undefined): number | null {
  if (item === undefined || item === null) return null;
  const parsed = z
    .string()
    .transform((text) => JSON.parse(text))
    .pipe(z.object({ updatedAt: z.number() }))
    .safeParse(item);
  return parsed.success ? versionOf(parsed.data.updatedAt) : null;
}

/**
 * The fields of a tracker read that differ from the cached row and the stored observation, each
 * with two unequal values, and whether the store must observe the stage again (also for a drift
 * or a cancel that the stored observation does not yet show, with no field that differs).
 */
function changedFields(
  store: Store,
  open: OpenConnection,
  card: TrackerCard,
  observed: ObservedStage,
  held: number | null,
): { readonly changed: FieldChange[]; readonly observe: boolean } {
  const cached = store.trackerCardRowsById(card.id).find((r) => r.connection === open.name);
  const tracker = {
    title: card.title,
    state_id: card.state.id,
    state_name: card.state.name,
    url: card.url,
    item: itemJson(card, held),
  };
  const changed: FieldChange[] = [];
  for (const field of TRACKER_FIELDS) {
    if (cached === undefined || cached[field] !== tracker[field]) {
      changed.push({ field, before: cached?.[field] ?? null, after: tracker[field] });
    }
  }
  const tracked = store.cardTrackerRow(keyIn(open, card.id));
  const observe = !observationUnchanged(tracked, observed);
  if (observe && tracked?.observed_stage !== observed) {
    changed.push({ field: "stage", before: tracked?.observed_stage ?? null, after: observed });
  }
  return { changed, observe };
}

/** Reads one card that devd wrote a stage for and stores what the read showed. */
export async function observeOneCard(
  cache: CardCache,
  open: OpenConnection,
  id: string,
): Promise<boolean> {
  const read = await readCard(open, id);
  if (!read.ok) return false;
  // This read exists to stamp `observed_at`, which the next pass reads: it always observes.
  remember(cache, open, read.value, true);
  return true;
}

/** Stamps the observation of a card that the pass's snapshot held, with no read of its own. */
export function observeKnownCard(cache: CardCache, open: OpenConnection, card: TrackerCard): void {
  remember(cache, open, card, true);
}

/** Caches a card a caller read, and stores what the read showed beside what devd wrote. */
export function rememberRead(cache: CardCache, open: OpenConnection, card: TrackerCard): void {
  remember(cache, open, card);
}

/** Writes what the tracker returned over the cached row: the tracker wins every difference. */
function remember(
  cache: CardCache,
  open: OpenConnection,
  card: TrackerCard,
  stamp = false,
): CardView {
  if (cache.readOnly === true) return cardView(open, card);
  const { store, clock } = cache;
  const key = keyIn(open, card.id);
  // A read older than what the cache holds shows a state that devd or a person has changed since.
  const readAt = versionOf(card.updatedAt);
  const heldAt = cachedVersion(
    store.trackerCardRowsById(card.id).find((r) => r.connection === open.name)?.item,
  );
  if (readAt !== null && heldAt !== null && readAt < heldAt) return cardView(open, card);
  if (open.devdProject !== undefined && isClosedState(open, card.state)) {
    store.dropPinnedCard(open.devdProject, keyIn(open, card.id));
  }
  const observed = observedOf(open, card.state);
  const { changed, observe } = changedFields(store, open, card, observed, heldAt);
  // Only a difference is written: a read of an unchanged card makes no write.
  if (changed.length > 0) {
    try {
      cardWriteLogger?.log({ kind: "card_write", card: key, changed });
    } catch {
      // A log that cannot be written never changes a card read.
    }
    store.upsertTrackerCard({
      connection: open.name,
      linear_id: card.id,
      title: card.title,
      state_id: card.state.id,
      state_name: card.state.name,
      url: card.url,
      refreshed_at: clock.now(),
      item: itemJson(card, heldAt),
    });
  }
  // The tracker read: what it showed is stored beside what devd wrote, never as the stage.
  if (stamp || observe) store.observeCardStage(key, observed);
  return cardView(open, card);
}

function cardView(open: OpenConnection, card: TrackerCard): CardView {
  return {
    connection: open.name,
    id: card.id,
    title: card.title,
    state: card.state.name,
    state_id: card.state.id,
    url: card.url,
    milestone: card.milestone,
    project: card.project,
    created_at: card.createdAt,
    ...(card.startedAt === undefined ? {} : { state_since: card.startedAt }),
    kind: card.kind,
    milestone_order: card.milestoneOrder,
    priority: card.priority,
    blocks: card.blocks,
  };
}

/** The state name a team uses for its backlog when its config does not name one. */
const DEFAULT_BACKLOG = "Backlog";
const DEFAULT_TODO = "Todo";

/** The state name a team uses for canceled cards when its config does not name one. */
const DEFAULT_CANCELED = "Canceled";

/** The working states: what a plain `devd card list` shows. A canceled card is not in it. */
const LISTED_STATES: readonly DevdState[] = ["ready", "in_progress", "in_review", "done"];

function canceledName(open: Pick<OpenConnection, "connection">): string {
  return open.connection.states.canceled ?? DEFAULT_CANCELED;
}

/** True when the tracker types the state canceled or, without a type, it has the canceled name. */
export function isCanceledState(
  open: Pick<OpenConnection, "connection">,
  state: Pick<TrackerState, "name" | "type">,
): boolean {
  return state.type === "canceled" || state.name === canceledName(open);
}

/**
 * True when the state closes a card: the tracker gives it a closed type, or, for a
 * state without a type, its name is the connection's done state or its canceled state.
 */
export function isClosedState(
  open: Pick<OpenConnection, "connection">,
  state: Pick<TrackerState, "name" | "type">,
): boolean {
  if (isClosedType(state.type)) return true;
  return state.name === open.connection.states.done || state.name === canceledName(open);
}

/** The state name the connection gives a devd state, or the backlog or todo. */
function stateName(open: OpenConnection, key: DevdState | "backlog" | "todo"): string {
  return key === "backlog"
    ? (open.connection.states.backlog ?? DEFAULT_BACKLOG)
    : key === "todo"
      ? (open.connection.states.todo ?? DEFAULT_TODO)
      : key === "canceled"
        ? canceledName(open)
        : open.connection.states[key];
}

function unknownState(
  open: OpenConnection,
  key: DevdState | "backlog" | "todo",
  team?: string,
): Result<never, CardError> {
  return err({
    kind: "unknown-state",
    connection: open.name,
    name: stateName(open, key),
    ...(team === undefined ? {} : { team }),
    ...(key === "backlog" ? { backlog: true } : {}),
  });
}

/** The ids of the state a devd state names in every listed team (one id for a one-team project). */
function stateIdsOf(
  open: OpenConnection,
  states: readonly TrackerState[],
  key: DevdState | "backlog" | "todo",
): Result<string[], CardError> {
  const name = stateName(open, key);
  const found = states.filter((s) => s.name === name);
  return found.length === 0 ? unknownState(open, key) : ok(found.map((s) => s.id));
}

/** The Linear state type a devd state falls back to when the team names it differently. */
const STATE_TYPE: Record<DevdState | "backlog" | "todo", string> = {
  backlog: "backlog",
  todo: "unstarted",
  ready: "unstarted",
  in_progress: "started",
  in_review: "started",
  done: "completed",
  canceled: "canceled",
};

/** The state of one team for a devd state: by the name the connection gives it, else by type. */
function teamState(
  open: OpenConnection,
  states: readonly TrackerState[],
  key: DevdState | "backlog" | "todo",
): TrackerState | undefined {
  const name = stateName(open, key);
  const byName = states.find((s) => s.name === name);
  if (byName !== undefined) return byName;
  const ofType = states.filter((s) => s.type === STATE_TYPE[key]);
  // Two started states: the one that names review is in review, the other is in progress.
  if (key === "in_review") return ofType.find((s) => /review/i.test(s.name));
  if (key === "in_progress") return ofType.find((s) => !/review/i.test(s.name));
  return ofType[0];
}

/**
 * The state id a card moves to: the one of the card's own team, never of another team. The
 * card is read for its current team (an old id of a moved card names the old team). The
 * listed states are used when they hold that team; otherwise the team's states are read.
 */
async function stateIdOfCard(
  open: OpenConnection,
  states: readonly TrackerState[],
  key: DevdState | "backlog" | "todo",
  id: string,
  known?: string,
): Promise<Result<string, CardError>> {
  const own = teamOf(open.connection);
  // The card is read for its current team: a card moved to another team keeps its old id.
  // A caller that already read the card passes its current identifier.
  let currentId = known;
  if (currentId === undefined) {
    const card = await open.tracker.card(trackerId(id));
    if (!card.ok) return err(trackerError(open, card.error));
    currentId = card.value.id;
  }
  const team = currentId.slice(0, currentId.lastIndexOf("-"));
  // States of a one-team project carry no team key: they are the connection team's.
  let pool = own === undefined ? [...states] : states.filter((s) => (s.team ?? own) === team);
  if (pool.length === 0) {
    const read = await open.tracker.states(team);
    if (!read.ok) return err(trackerError(open, read.error));
    pool = read.value;
  }
  const found = teamState(open, pool, key);
  return found === undefined ? unknownState(open, key, team) : ok(found.id);
}

/** The ids of the listed states in every team (todo where a team has it), and those of done. */
function listedStateIds(
  open: OpenConnection,
  states: readonly TrackerState[],
): Result<{ all: string[]; done: string[] }, CardError> {
  const all: string[] = [];
  let done: string[] = [];
  for (const key of LISTED_STATES) {
    const found = stateIdsOf(open, states, key);
    if (!found.ok) return found;
    all.push(...found.value);
    if (key === "done") done = found.value;
  }
  const todo = stateIdsOf(open, states, "todo");
  if (todo.ok) all.push(...todo.value.filter((id) => !all.includes(id)));
  return ok({ all, done });
}

/** Maps devd states, or the backlog, to the team's state ids. */
async function stateIds(
  open: OpenConnection,
  wanted: readonly (DevdState | "backlog")[],
  /** States added when the team has them, and skipped when it does not. */
  extra: readonly "todo"[] = [],
): Promise<Result<string[], CardError>> {
  const states = await open.tracker.states();
  if (!states.ok) return err(trackerError(open, states.error));
  const ids: string[] = [];
  for (const key of wanted) {
    const found = stateIdsOf(open, states.value, key);
    if (!found.ok) return found;
    ids.push(...found.value);
  }
  for (const key of extra) {
    const found = stateIdsOf(open, states.value, key);
    if (found.ok) ids.push(...found.value.filter((id) => !ids.includes(id)));
  }
  return ok(ids);
}

export type CardCache = {
  readonly store: Store;
  readonly clock: Clock;
  /** True under `DEVD_READ_ONLY=1`: a read caches nothing and drops no pinned card. */
  readonly readOnly?: boolean;
  /** True for a list that a person reads: it holds every card read, in scope or not. */
  readonly display?: boolean;
};

/** A card with its description, as `devd card show --body` prints it. */
export type CardDetailView = CardView & {
  readonly description: string;
  readonly comments: readonly string[];
};

/** Reads the card from the tracker, never from the cache, and caches what it read. */
export async function showCard(
  cache: CardCache,
  open: OpenConnection,
  id: string,
): Promise<Result<CardView, CardError>> {
  const card = await showCardBody(cache, open, id);
  if (!card.ok) return card;
  const { description: _, comments: __, ...view } = card.value;
  return ok(view);
}

/** The line `devd card show` prints for a card. */
type ShownCard = Pick<CardView, "id" | "state" | "title" | "project" | "milestone">;
export const cardShowLine = (c: ShownCard) =>
  `${c.id}  ${c.state}  ${c.title}  project: ${c.project ?? "none"}  milestone: ${c.milestone ?? "none"}`;

/** The text `devd card show --body` prints: the line, the description and each comment. */
export function cardBodyText(
  card: ShownCard & Pick<CardDetailView, "description" | "comments">,
): string {
  const comments = card.comments.map((c) => `\n\nComment: ${c}`).join("");
  return `${cardShowLine(card)}\n\n${card.description}${comments}`;
}

/** `showCard` with the description of the same single tracker read. */
export async function showCardBody(
  cache: CardCache,
  open: OpenConnection,
  id: string,
  known?: TrackerCardDetail,
): Promise<Result<CardDetailView, CardError>> {
  // A caller that has just read the card passes it, so the tracker is read once.
  const card = known === undefined ? await open.tracker.card(trackerId(id)) : ok(known);
  if (!card.ok) return err(trackerError(open, card.error));
  const view = remember(cache, open, card.value);
  return ok({ ...view, description: card.value.description, comments: card.value.comments });
}

/** Reads one card with its description from the tracker, for a gate that needs its text. */
export async function readCard(
  open: OpenConnection,
  id: string,
): Promise<Result<TrackerCardDetail, CardError>> {
  const card = await open.tracker.card(trackerId(id));
  return card.ok ? card : err(trackerError(open, card.error));
}

/** Reads the card and caches what the read showed: the view of a card whose write needed no send. */
export async function viewOfCard(
  cache: CardCache,
  open: OpenConnection,
  id: string,
): Promise<Result<CardView, CardError>> {
  const read = await readCard(open, id);
  return read.ok ? ok(remember(cache, open, read.value)) : read;
}

export const RELEASE_TITLE = /^Release \d+\.\d+\.\d+$/;

/**
 * The refusal text when a card's own content bars it from a session, else null: no numbered
 * acceptance criteria, or a base card not yet in the project's done state. A canceled base
 * is closed without being done and never will be, so it does not bar the card, also when devd
 * once landed it and its record did not accept that landing. `devd spawn` calls this.
 * A release card waits for no base. A failed read of the links does not refuse.
 * `outside(base)`: true, or the reason text (`outsideReason`), when devd landed the base and its
 * own record does not accept that landing; such a base is not done, whatever the tracker shows.
 * For a base that the tracker shows Done, the refusal line gives that reason text.
 */
export async function refuseCardContent(
  open: OpenConnection,
  card: { readonly id: string; readonly title: string; readonly description: string },
  outside: (base: string) => boolean | string | null,
): Promise<string | null> {
  const noCriteria = noCriteriaRefusal(card.id, card.description);
  if (noCriteria !== null) return noCriteria;
  if (RELEASE_TITLE.test(card.title)) return null;
  const bases = await open.tracker.blockedBy(trackerId(card.id));
  if (!bases.ok) return null;
  const unmet: { id: string; state: string; why: string | null }[] = [];
  for (const b of bases.value) {
    if (isCanceledState(open, { name: b.state })) continue;
    const out = outside(keyIn(open, b.id));
    const rejected = out === true || (typeof out === "string" && out !== "");
    const notDone = b.state !== open.connection.states.done;
    if (!rejected && !notDone) continue;
    const why = typeof out === "string" && b.state === open.connection.states.done ? out : null;
    unmet.push({ id: b.id, state: b.state, why });
  }
  if (unmet.length === 0) return null;
  return unmet
    .map(
      (b) =>
        `devd spawn: refused: card ${card.id} waits for ${b.id}${b.why === null ? ` (${b.state})` : `: ${b.why}`}; nothing was created\n`,
    )
    .join("");
}

/** How far back the plain list reads Done cards: those updated in the last 24 hours. */
const DONE_LISTED_MS = 24 * 60 * 60 * 1000;

/** `keepInSet`, or every card when the caller asked for a milestone by name. */
function inSetUnless<T extends { readonly id: string; readonly milestone: string | null }>(
  any: boolean,
  store: Store,
  open: OpenConnection,
  cards: readonly T[],
): T[] {
  return any ? [...cards] : keepInSet(store, open, cards);
}

/**
 * With `ready`, the unblocked cards in the team's ready state, in pick order (see rank.ts); otherwise
 * those in any open devd state or in todo, in the order the tracker gave them, then the Done
 * cards updated in the last 24 hours.
 */
/** What a ready listing saw of the owner focus. */
export type FocusRead = {
  steps: FocusSteps;
  /** The ready cards outside the focus, with the reason. */
  refused: { card: string; reason: string }[];
  /** The unblocked ready cards that the milestone list leaves out. */
  outside?: string[];
  /** The unblocked ready cards the focus refuses, in pick order: the fallback pick candidates. */
  fallback?: string[];
};

/**
 * The ready cards, and the open cards the focus steps come from. Without a focus list this is
 * the one read of the ready states; with one it is the one read of every open state.
 */
async function readyCards(
  cache: CardCache,
  open: OpenConnection,
  states: readonly TrackerState[],
  readyIds: readonly string[],
): Promise<Result<{ ready: TrackerCard[]; open: TrackerCard[] }, TrackerError>> {
  if (open.focusEpics === undefined) {
    const cards = await open.tracker.cardsInStates(readyIds);
    return cards.ok ? ok({ ready: visible(cache, open, cards.value), open: [] }) : cards;
  }
  const ids = states.filter((st) => !isClosedState(open, st)).map((st) => st.id);
  const cards = await open.tracker.cardsInStates(ids);
  if (!cards.ok) return cards;
  const seen = visible(cache, open, cards.value);
  return ok({
    ready: seen.filter((c) => readyIds.includes(c.state.id)),
    open: seen,
  });
}

export async function listCards(
  cache: CardCache,
  open: OpenConnection,
  ready: boolean,
  anyMilestone = false,
  dropped?: { cards: TrackerCard[] },
  /** Filled with the focus steps and the ready cards outside the focus, when a focus list is set. */
  focus?: FocusRead,
): Promise<Result<CardView[], CardError>> {
  if (!ready) {
    const states = await open.tracker.states();
    if (!states.ok) return err(trackerError(open, states.error));
    const ids = listedStateIds(open, states.value);
    if (!ids.ok) return ids;
    const doneIds = new Set(ids.value.done);
    const openIds = ids.value.all.filter((id) => !doneIds.has(id));
    const read = await open.tracker.cardsInStates(openIds);
    if (!read.ok) return err(trackerError(open, read.error));
    const cards = ok(visible(cache, open, read.value));
    // The open cards of this one read also give the focus: no read per card.
    if (focus !== undefined && open.focusEpics !== undefined) {
      const steps = focusSteps(open, cards.value);
      const refused = cards.value.flatMap((c) => {
        const why = focusRefusal(open, c, steps);
        return why === null ? [] : [{ card: c.id, reason: why }];
      });
      Object.assign(focus, { steps, refused });
    }
    // Done holds every finished card: only the recent ones are read.
    const done =
      doneIds.size === 0
        ? ok([])
        : await open.tracker.cardsInStates([...doneIds], cache.clock.now() - DONE_LISTED_MS);
    if (!done.ok) return err(trackerError(open, done.error));
    const doneSeen = visible(cache, open, done.value);
    const inside = onlyInside(open, [...cards.value, ...doneSeen], dropped);
    const seen = cache.store.atomically(() => inside.map((c) => remember(cache, open, c)));
    return ok(seen);
  }
  return listReady(cache, open, anyMilestone, dropped, focus);
}

/** The ready list: the unblocked ready cards of the focus, in pick order. */
async function listReady(
  cache: CardCache,
  base: OpenConnection,
  anyMilestone: boolean,
  dropped: { cards: TrackerCard[] } | undefined,
  focus: FocusRead | undefined,
): Promise<Result<CardView[], CardError>> {
  const open = withMilestoneList(cache.store, base);
  const states = await open.tracker.states();
  if (!states.ok) return err(trackerError(open, states.error));
  const ids = stateIdsOf(open, states.value, "ready");
  if (!ids.ok) return ids;
  // A focus list reads the open cards in one call, as the open read of the pass does: the
  // steps come from them, and the ready cards are the ones in a ready state.
  const cards = await readyCards(cache, open, states.value, ids.value);
  if (!cards.ok) return err(trackerError(open, cards.error));
  const steps = focusSteps(open, cards.value.open);
  const judged = judgeBlockers(cache.store, open, cards.value.ready);
  const refused = judged.flatMap((c) => {
    const why = focusRefusal(open, c, steps);
    return why === null ? [] : [{ card: c.id, reason: why }];
  });
  if (focus !== undefined) Object.assign(focus, { steps, refused });
  if (focus !== undefined && !anyMilestone)
    focus.outside = judged
      .filter(isUnblocked)
      .filter((c) => outsideMilestoneList(open, c))
      .map((c) => c.id);
  const unblocked = judged.filter((c) => focusRefusal(open, c, steps) === null).filter(isUnblocked);
  const current = await currentMilestones(open, unblocked);
  if (!current.ok) return current;
  if (focus !== undefined && (open.focusEpics !== undefined || focusSet(open))) {
    const outsideFocus = judged
      .filter(isUnblocked)
      .filter((c) => focusRefusal(open, c, steps) !== null);
    const outsideCurrent = await currentMilestones(open, outsideFocus);
    if (!outsideCurrent.ok) return outsideCurrent;
    const ordered = onlyInside(
      open,
      pinnedStart(
        orderReady(outsideFocus, outsideCurrent.value, open.rankKeys),
        open.devdProject === undefined ? [] : cache.store.pinnedCards(open.devdProject),
        heldCards(cache.store, open.devdProject),
        (c) => keyIn(open, c.id),
        open.repairCards,
      ),
      undefined,
    );
    focus.fallback = ordered.map((c) => c.id);
  }
  const wanted = onlyInside(
    open,
    pinnedStart(
      inSetUnless(
        anyMilestone,
        cache.store,
        open,
        currentFirst(open, steps, orderReady(unblocked, current.value, open.rankKeys)),
      ),
      open.devdProject === undefined ? [] : cache.store.pinnedCards(open.devdProject),
      heldCards(cache.store, open.devdProject),
      (c) => keyIn(open, c.id),
      open.repairCards,
    ),
    dropped,
  );
  const seen = cache.store.atomically(() =>
    wanted.map(
      (c): ReadyCardView => ({
        ...remember(cache, open, c),
        rank: c.rank,
        open_blockers: c.blockedBy.filter((b) => !b.done).map((b) => b.id),
      }),
    ),
  );
  return ok(seen);
}

/**
 * The cards of a read that a step may act on: those in the scope of the project's `owns`. A
 * display list keeps all. A card outside is not cached either.
 */
function visible(
  cache: CardCache,
  open: OpenConnection,
  cards: readonly TrackerCard[],
): TrackerCard[] {
  return cache.display === true
    ? [...cards]
    : cards.filter((c) => cache.store.ownsAllows(open.owns, itemOf(c)));
}

/** The cards that `focusRefusal` accepts, with the steps read from the open cards as the ready list does. */
async function insideFocus(
  open: OpenConnection,
  cards: readonly TrackerCard[],
): Promise<Result<TrackerCard[], CardError>> {
  let steps: FocusSteps | undefined;
  if (open.focusEpics !== undefined) {
    const states = await open.tracker.states();
    if (!states.ok) return err(trackerError(open, states.error));
    const openIds = states.value.filter((st) => !isClosedState(open, st)).map((st) => st.id);
    const openCards = await open.tracker.cardsInStates(openIds);
    if (!openCards.ok) return err(trackerError(open, openCards.error));
    steps = focusSteps(open, openCards.value);
  }
  return ok(cards.filter((c) => focusRefusal(open, c, steps) === null));
}

/**
 * The team's cards in its backlog state, blocked or not, in the same pick order as the
 * ready list. The backlog is not a devd state, so no other list shows it.
 */
export async function listBacklog(
  cache: CardCache,
  base: OpenConnection,
  scope?: { project: string; milestone: string },
  anyMilestone = false,
  dropped?: { cards: TrackerCard[] },
  /** Set only by the groom: drops each card that the owner focus refuses, as the spawn path does. */
  inFocus = false,
): Promise<Result<CardView[], CardError>> {
  const open = withRepairCards(cache.store, base);
  const ids = await stateIds(open, ["backlog"]);
  if (!ids.ok) return ids;
  const read = await open.tracker.cardsInStates(ids.value);
  if (!read.ok) return err(trackerError(open, read.error));
  const cards = ok(visible(cache, open, read.value));
  const kept = inFocus ? await insideFocus(open, cards.value) : ok(cards.value);
  if (!kept.ok) return kept;
  const listed = kept.value;
  const selected =
    scope === undefined
      ? listed
      : listed.filter(
          (c) =>
            (c.project === scope.project ||
              (scope.project === open.project && inOpenProject(open, c.project, c.projectId))) &&
            milestoneMatches(c.milestone, scope.milestone),
        );
  // Within one milestone every card has equal current-milestone precedence.
  const scopedCurrent = new Map<string, string>();
  if (scope !== undefined)
    for (const card of selected)
      if (card.projectId !== null) scopedCurrent.set(card.projectId, scope.milestone);
  const current = scope === undefined ? await currentMilestones(open, selected) : ok(scopedCurrent);
  if (!current.ok) return current;
  const wanted = onlyInside(
    open,
    pinnedStart(
      inSetUnless(
        anyMilestone,
        cache.store,
        open,
        orderReady(selected, current.value, open.rankKeys),
      ),
      open.devdProject === undefined ? [] : cache.store.pinnedCards(open.devdProject),
      new Set<string>(),
      (c) => keyIn(open, c.id),
      open.repairCards,
    ),
    dropped,
  );
  return ok(cache.store.atomically(() => wanted.map((c) => remember(cache, open, c))));
}

/** A started or ready card of the project that waits on blockers which are not done. */
/** One open card of the team with its open blockers: what the blocker computation walks. */
export type OpenNode = {
  readonly id: string;
  readonly state: string;
  readonly project: string | null;
  readonly projectId: string | null;
  readonly blockers: readonly string[];
  readonly complete: boolean;
};

/** Every card of the team that is not done or canceled, the backlog included, in tracker order. */
export async function listOpenGraph(
  store: Store,
  open: OpenConnection,
): Promise<Result<{ nodes: OpenNode[]; outside: Set<string> }, CardError>> {
  const states = await open.tracker.states();
  if (!states.ok) return err(trackerError(open, states.error));
  const ids = states.value.filter((s) => !isClosedState(open, s)).map((s) => s.id);
  const cards = await open.tracker.cardsInStates(ids);
  if (!cards.ok) return err(trackerError(open, cards.error));
  const kept = keepInSet(store, open, cards.value);
  const inSet = new Set(kept.map((c) => c.id));
  return ok({
    nodes: kept.map(openNode),
    outside: new Set(cards.value.filter((c) => !inSet.has(c.id)).map((c) => c.id)),
  });
}

const openNode = (c: TrackerCard): OpenNode => ({
  id: c.id,
  state: c.state.name,
  project: c.project,
  projectId: c.projectId,
  blockers: c.blockedBy.filter((b) => !b.done).map((b) => b.id),
  complete: c.blockersComplete,
});

/** A ready card of the set whose open blocker is a card outside the set. */
export type OutsideBlock = { readonly card: string; readonly blocker: string };

/** The ready cards in the set that wait for an open card outside it. Empty with no set. */
export async function listOutsideBlocks(
  store: Store,
  open: OpenConnection,
): Promise<Result<OutsideBlock[], CardError>> {
  if (milestoneSetOf(store, open).length === 0) return ok([]);
  const states = await open.tracker.states();
  if (!states.ok) return err(trackerError(open, states.error));
  const ready = stateIdsOf(open, states.value, "ready");
  if (!ready.ok) return ready;
  const ids = states.value.filter((s) => !isClosedState(open, s)).map((s) => s.id);
  const cards = await open.tracker.cardsInStates(ids);
  if (!cards.ok) return err(trackerError(open, cards.error));
  const inSet = new Set(keepInSet(store, open, cards.value).map((c) => c.id));
  const found: OutsideBlock[] = [];
  for (const c of cards.value) {
    if (!ready.value.includes(c.state.id) || !inSet.has(c.id)) continue;
    for (const b of c.blockedBy)
      if (!b.done && cards.value.some((o) => o.id === b.id) && !inSet.has(b.id))
        found.push({ card: c.id, blocker: b.id });
  }
  return ok(found);
}

/** The views of the team's open cards that the TL wake needs, all from one tracker read. */
export type OpenCards = {
  /** The ids of the cards in the state of this name, in tracker order. */
  inState(name: string): string[];
  /**
   * The ids in pick order under `rank.keys`, with In Progress and In Review cards marked as
   * started. One selector for stopped sessions and ready cards. Ids the read lacks are dropped.
   */
  order(ids: readonly string[]): Promise<Result<string[], CardError>>;
  /** The ready list, as `listCards(…, true)` gives it. */
  ready(): Promise<Result<ReadyCardView[], CardError>>;
  /** The backlog, as `listBacklog` with no scope gives it. */
  backlog(): Promise<Result<CardView[], CardError>>;
  /** The open graph, as `listOpenGraph` gives it. */
  readonly graph: readonly OpenNode[];
  /** The card of this id from the read, or undefined when the read does not hold it. */
  card(id: string): TrackerCard | undefined;
  /** The tracker projects whose milestones were read so far, in read order. */
  milestoneProjects(): string[];
};

/**
 * Reads the team's states once and its open cards (every state but done and canceled) once,
 * and builds the listed, ready, backlog and graph views from that read. The listed and ready
 * states must exist, as `listCards` requires; the backlog state is checked only when the
 * backlog is asked for. Each card is cached once, and each tracker project's milestones are
 * read at most once.
 */
export async function readOpenCards(
  cache: CardCache,
  base: OpenConnection,
  /** Counts the `states` and `cardsInStates` calls made. */
  calls: { base: number } = { base: 0 },
): Promise<Result<OpenCards, CardError>> {
  const open = withMilestoneList(cache.store, base);
  calls.base++;
  const states = await open.tracker.states();
  if (!states.ok) return err(trackerError(open, states.error));
  const listedRead = listedStateIds(open, states.value);
  if (!listedRead.ok) return listedRead;
  const listed = listedRead.value.all;
  const readyId = stateIdsOf(open, states.value, "ready");
  if (!readyId.ok) return readyId;
  const ids = states.value.filter((st) => !isClosedState(open, st)).map((st) => st.id);
  calls.base++;
  const read = await open.tracker.cardsInStates(ids);
  if (!read.ok) return err(trackerError(open, read.error));
  const all = judgeBlockers(cache.store, open, visible(cache, open, read.value));
  const steps = focusSteps(open, all);
  const views = new Map<string, CardView>();
  const view = (c: TrackerCard): CardView => {
    const known = views.get(c.id);
    if (known !== undefined) return known;
    const made = remember(cache, open, c);
    views.set(c.id, made);
    return made;
  };
  const listedIds = new Set(listed);
  cache.store.atomically(() => {
    for (const c of all) if (listedIds.has(c.state.id) && insideSet(open, c)) view(c);
  });
  const milestones = new Map<string, Awaited<ReturnType<Tracker["openMilestones"]>>>();
  return ok({
    inState: (name) =>
      all.filter((c) => c.state.name === name && insideSet(open, c)).map((c) => c.id),
    async order(ids) {
      const wanted = new Set(ids);
      const picked = all.filter((c) => wanted.has(c.id) && insideSet(open, c));
      const current = await currentMilestones(open, picked, milestones);
      if (!current.ok) return current;
      const startedNames = new Set([
        open.connection.states.in_progress,
        open.connection.states.in_review,
      ]);
      const marked = picked.map((c) => ({ ...c, started: startedNames.has(c.state.name) }));
      return ok(
        repairFirst(
          startOrder(orderReady(marked, current.value, open.rankKeys)),
          open.repairCards,
          (c) => c.id,
        ).map((c) => c.id),
      );
    },
    async ready() {
      const unblocked = all
        .filter((c) => readyId.value.includes(c.state.id) && focusRefusal(open, c, steps) === null)
        .filter(isUnblocked);
      const current = await currentMilestones(open, unblocked, milestones);
      if (!current.ok) return current;
      const wanted = onlyInside(
        open,
        pinnedStart(
          keepInSet(
            cache.store,
            open,
            currentFirst(open, steps, orderReady(unblocked, current.value, open.rankKeys)),
          ),
          open.devdProject === undefined ? [] : cache.store.pinnedCards(open.devdProject),
          heldCards(cache.store, open.devdProject),
          (c) => keyIn(open, c.id),
          open.repairCards,
        ),
      );
      return ok(
        cache.store.atomically(() =>
          wanted.map(
            (c): ReadyCardView => ({
              ...view(c),
              rank: c.rank,
              open_blockers: c.blockedBy.filter((b) => !b.done).map((b) => b.id),
            }),
          ),
        ),
      );
    },
    async backlog() {
      const backlogId = stateIdsOf(open, states.value, "backlog");
      if (!backlogId.ok) return backlogId;
      const selected = all.filter((c) => backlogId.value.includes(c.state.id));
      const current = await currentMilestones(open, selected, milestones);
      if (!current.ok) return current;
      const wanted = onlyInside(
        open,
        pinnedStart(
          keepInSet(cache.store, open, orderReady(selected, current.value, open.rankKeys)),
          open.devdProject === undefined ? [] : cache.store.pinnedCards(open.devdProject),
          new Set<string>(),
          (c) => keyIn(open, c.id),
          open.repairCards,
        ),
      );
      return ok(cache.store.atomically(() => wanted.map((c) => view(c))));
    },
    graph: all.map(openNode),
    card: (id) => all.find((c) => c.id === trackerIdOf(id)),
    milestoneProjects: () => [...milestones.keys()],
  });
}

/**
 * Every card of one tracker project, in any state and any team, in the order the tracker
 * gave them. Each card is cached as the other lists do. Nothing is changed in the tracker.
 */
export async function listProjectCards(
  cache: CardCache,
  open: OpenConnection,
  projectId: string,
): Promise<Result<CardView[], CardError>> {
  const cards = await open.tracker.cardsOfProject(projectId);
  if (!cards.ok) return err(trackerError(open, cards.error));
  return ok(cache.store.atomically(() => cards.value.map((c) => remember(cache, open, c))));
}

/** The cards a live Engineer session of the project holds. */
function heldCards(store: Store, project: string | undefined): Set<string> {
  const held = new Set<string>();
  for (const s of store.liveSessions()) {
    const live = s.role === "engineer";
    if (live && s.card_id !== null && s.project === project) held.add(s.card_id);
  }
  return held;
}

/** A card is ready to pick when every blocker is done and the tracker showed them all. */
/**
 * True when devd counts the blocker as met: the tracker shows it completed or canceled, and a
 * completed blocker that devd landed has devd's own acceptance (`outsideDone` is false).
 */
export function blockerMet(store: Store, open: OpenConnection, b: TrackerBlocker): boolean {
  return b.done && (b.canceled === true || !outsideDone(store, keyIn(open, b.id), open.name));
}

/** The cards with each blocker's `done` as devd counts it (see `blockerMet`). */
export function judgeBlockers(
  store: Store,
  open: OpenConnection,
  cards: readonly TrackerCard[],
): TrackerCard[] {
  return cards.map((c) =>
    c.blockedBy.every((b) => b.done === blockerMet(store, open, b))
      ? c
      : { ...c, blockedBy: c.blockedBy.map((b) => ({ ...b, done: blockerMet(store, open, b) })) },
  );
}

const isUnblocked = (c: TrackerCard) => c.blockersComplete && c.blockedBy.every((b) => b.done);

/**
 * The current milestone of each tracker project the cards belong to: the first open one the
 * tracker returns. For the connection's own project, the config's name wins when set.
 */
async function currentMilestones(
  open: OpenConnection,
  cards: readonly TrackerCard[],
  /** The reads already made in this call, by tracker project; each project is read once. */
  read?: Map<string, Awaited<ReturnType<Tracker["openMilestones"]>>>,
): Promise<Result<Map<string, string>, CardError>> {
  const current = new Map<string, string>();
  const projectIds = new Map<string, string | null>();
  for (const c of cards) {
    if (c.projectId !== null && !projectIds.has(c.projectId))
      projectIds.set(c.projectId, c.project);
  }
  // Start every missing read at once; the answers are then used in the order of the cards.
  const answers = await Promise.all(
    [...projectIds.keys()].map(async (projectId) => {
      const known = read?.get(projectId);
      if (known !== undefined) return known;
      const answer = await open.tracker.openMilestones(projectId);
      read?.set(projectId, answer);
      return answer;
    }),
  );
  const names = [...projectIds.values()];
  for (const [i, projectId] of [...projectIds.keys()].entries()) {
    const milestones = answers[i];
    if (milestones === undefined) continue;
    if (!milestones.ok) return err(trackerError(open, milestones.error));
    const configured = names[i] === open.project ? open.currentMilestone : undefined;
    const first = configured ?? milestones.value[0]?.name;
    if (first !== undefined) current.set(projectId, first);
  }
  return ok(current);
}

/** What `readStartOrder` returns: the cards it could read, and the current milestone of each project. */
export type StartOrderRead = {
  readonly cards: ReadonlyMap<string, Rankable>;
  readonly current: ReadonlyMap<string, string>;
  readonly keys: readonly RankKey[] | undefined;
};

/**
 * Reads the order fields of the given cards, for a caller that ranks them itself. A card that
 * cannot be read is left out: the caller orders it as a card with no blocks. A failed milestone
 * read leaves `current` empty.
 */
export async function readStartOrder(
  open: OpenConnection,
  ids: readonly string[],
): Promise<StartOrderRead> {
  const startedNames = new Set([
    open.connection.states.in_progress,
    open.connection.states.in_review,
  ]);
  const cards = new Map<string, Rankable>();
  const read: TrackerCard[] = [];
  for (const id of ids) {
    const card = await readCard(open, id);
    if (!card.ok) continue;
    read.push(card.value);
    cards.set(id, { ...card.value, started: startedNames.has(card.value.state.name) });
  }
  const current = await currentMilestones(open, read);
  return { cards, current: current.ok ? current.value : new Map(), keys: open.rankKeys };
}

export async function moveCard(
  cache: CardCache,
  open: OpenConnection,
  id: string,
  state: MoveState,
  options?: {
    refusal?: () => string | null;
    /** Read right before the status write: a returned line refuses the move (a compare-and-set). */
    beforeWrite?: () => Promise<string | null>;
    /** The card's current identifier, when the caller already read the card in this pass. */
    currentId?: string;
    /** The stage this write carries: stored as `written_stage` before the read is cached. */
    wrote?: WrittenStage;
  },
): Promise<Result<CardView, CardError>> {
  const states = await open.tracker.states();
  if (!states.ok) return err(trackerError(open, states.error));
  const target = await stateIdOfCard(open, states.value, state, id, options?.currentId);
  if (!target.ok) return target;
  const refusal = options?.refusal?.();
  if (refusal != null) return err({ kind: "refused", detail: refusal });
  const late = await options?.beforeWrite?.();
  if (late != null) return err({ kind: "refused", detail: late });
  const moved = await open.tracker.setState(trackerId(id), target.value);
  if (!moved.ok) return err(trackerError(open, moved.error));
  // The write is recorded before the read is observed, so the read agrees with it.
  if (options?.wrote !== undefined && cache.readOnly !== true)
    cache.store.setWrittenStage(keyIn(open, id), options.wrote);
  const view = remember(cache, open, moved.value);
  // A blocked Engineer that merged first would keep its blocked exit for a Done card. devd's
  // acceptance is checked again inside the write's transaction: a new landing or FAIL recorded
  // while setState was in flight keeps the Engineer blocked.
  if (state === "done") {
    const key = keyIn(open, id);
    cache.store.endCard(key, "done", () => outsideDone(cache.store, key, open.name));
  }
  return ok(view);
}

/** Why a card with a live Engineer session may not go back to Todo or the backlog; else null. */
export function liveEngineerRefusal(
  cache: CardCache,
  open: OpenConnection,
  id: string,
): string | null {
  const key = keyIn(open, id);
  const live = cache.store.liveSessions().find((s) => s.role === "engineer" && s.card_id === key);
  return live === undefined
    ? null
    : `${id} has a live Engineer session (${live.name}, ${live.status}); run \`devd stop ${live.name}\` first`;
}

/**
 * Returns a card to the backlog or to todo. Only a card with no live Engineer session may
 * go: the session's state alone decides (running or waiting-in-hook is live, gone is not),
 * and its machine is never asked. The move creates no session and queues no spawn.
 */
export async function returnCard(
  cache: CardCache,
  open: OpenConnection,
  id: string,
  state: "backlog" | "todo",
  options?: { readonly wrote?: WrittenStage },
): Promise<Result<CardView, CardError>> {
  const key = keyIn(open, id);
  const refused = liveEngineerRefusal(cache, open, id);
  if (refused !== null) return err({ kind: "refused", detail: refused });
  const states = await open.tracker.states();
  if (!states.ok) return err(trackerError(open, states.error));
  const target = await stateIdOfCard(open, states.value, state, id);
  if (!target.ok) return target;
  const moved = await open.tracker.setState(trackerId(id), target.value);
  if (!moved.ok) return err(trackerError(open, moved.error));
  if (options?.wrote !== undefined && cache.readOnly !== true)
    cache.store.setWrittenStage(key, options.wrote);
  return ok(remember(cache, open, moved.value));
}

/** The tracker project of a card: its name and, when known, its id. */
type ProjectRef = { readonly project: string | null; readonly projectId?: string | null };

/**
 * The one answer to "is this card inside the devd project's tracker projects". A project with
 * no set has no limit, so every card is inside. With a set, a card is inside when its project
 * matches a member by id or by name; a card with no project is outside.
 */
function insideSet(open: Pick<OpenConnection, "projectSet">, card: ProjectRef): boolean {
  const set = open.projectSet;
  if (set === undefined) return true;
  return set.some(
    (m) =>
      (card.project !== null && m === card.project) ||
      (card.projectId !== undefined && card.projectId !== null && m === card.projectId),
  );
}

/**
 * The cards of `cards` that are inside the set, in order. The others go to
 * `dropped` when given. This is the last step of a selection: a card dropped here passed every
 * other filter.
 */
function onlyInside<T extends ProjectRef & { readonly id: string }>(
  open: Pick<OpenConnection, "projectSet">,
  cards: readonly T[],
  dropped?: { cards: T[] },
): T[] {
  if (open.projectSet === undefined) return [...cards];
  const kept: T[] = [];
  for (const c of cards) {
    if (insideSet(open, c)) kept.push(c);
    else dropped?.cards.push(c);
  }
  return kept;
}

/**
 * Whether a card's tracker project is one the devd project reads. With a set, the set decides
 * (by id or by name). With none, the project's own tracker project name or its card project.
 * A card of a list has already passed `onlyInside`, so a caller that has only the name of such
 * a card passes no id: the list decided, and a set member that is an id still matches.
 */
export function inOpenProject(
  open: Pick<OpenConnection, "project" | "cardTarget" | "projectSet">,
  project: string | null,
  projectId?: string | null,
): boolean {
  if (project === null) return false;
  if (open.projectSet === undefined)
    return project === open.project || project === open.cardTarget?.project;
  return projectId === undefined ? true : insideSet(open, { project, projectId });
}

/** The text of a refusal for a card outside the set: its id, its tracker project and the set. */
function outsideText(
  id: string,
  found: CardProject | null,
  set: readonly string[],
  devdProject: string | undefined,
): string {
  const where = found === null ? "no project" : `project "${found.name}"`;
  const own = devdProject === undefined ? "" : ` of project ${devdProject}`;
  return `${id} is in ${where}, outside the tracker projects${own}: ${set.map((m) => `"${m}"`).join(", ")}`;
}

/**
 * The guard of every write for a card: null when the devd project has no set or the card is
 * inside it. A card outside is refused before any write, unless a session of this project
 * holds it (it started before the set applied) and the caller passes `started`: only a comment,
 * a move and the finish of that card use it. Every other write needs membership.
 */
export async function writeRefusal(
  store: Store,
  open: OpenConnection,
  id: string,
  options: { started?: true } = {},
): Promise<CardError | null> {
  const set = open.projectSet;
  if (set === undefined) return null;
  const found = await open.tracker.cardProject(trackerId(id));
  if (!found.ok) {
    // A card the tracker does not know keeps its own error; any other failure names the card.
    const failed = trackerError(open, found.error);
    return found.error.kind === "not-found"
      ? failed
      : { kind: "refused", detail: `${id}: ${describeCardError(failed)}` };
  }
  if (insideSet(open, { project: found.value?.name ?? null, projectId: found.value?.id ?? null }))
    return null;
  if (
    options.started === true &&
    open.devdProject !== undefined &&
    store.engineerSessionsOfCard(keyIn(open, id), open.devdProject).length > 0
  )
    return null;
  return { kind: "refused", detail: outsideText(id, found.value, set, open.devdProject) };
}

/** The project a new card goes to: `card_project`, else `own` (the project's own), else `fallback`. */
export function cardProject(
  open: Pick<OpenConnection, "cardTarget">,
  own: string | undefined,
  fallback: string,
): string {
  return open.cardTarget?.project ?? own ?? fallback;
}

/** The `team` and `parent` fields of a create input, left out when the target has none. */
export function teamAndParent(target: NewCardTarget): { team?: string; parent?: string } {
  return {
    ...(target.team === undefined ? {} : { team: target.team }),
    ...(target.parent === undefined ? {} : { parent: target.parent }),
  };
}

/** Where `card create` and the other writers file a card, and under which parent. */
export type NewCardTarget = {
  readonly project: string;
  readonly team?: string;
  readonly parent?: string;
};

/**
 * The team, the project and the parent for a new card. The parent is `parent` if given, else
 * `card_parent_default`; `card_parent_required` refuses a card with neither. A parent is a
 * card of the connection's own team (the plan team), never of the card team: the tracker
 * names the card the parent id stands for now, so an old id of a card that moved to the card
 * team is refused and an old id of a card that is in the plan team is accepted.
 */
export async function newCardTarget(
  open: Pick<OpenConnection, "connection" | "cardTarget" | "tracker" | "name" | "redact">,
  /** The project the card goes to: see `cardProject`. */
  project: string,
  parent?: string,
): Promise<Result<NewCardTarget, CardError>> {
  const target = open.cardTarget;
  if (open.connection.kind !== "linear") {
    return parent === undefined
      ? ok({ project })
      : err({ kind: "refused", detail: "a card of a file connection takes no parent" });
  }
  const chosen = parent ?? target?.parentDefault;
  if (chosen === undefined) {
    return target?.parentRequired === true
      ? err({
          kind: "refused",
          detail: "card_parent_required is true: give --parent <card> or set card_parent_default",
        })
      : ok({ project, ...(target?.team === undefined ? {} : { team: target.team }) });
  }
  const team = open.connection.team;
  const found = await open.tracker.card(trackerId(chosen));
  if (!found.ok) return err(trackerError(open, found.error));
  if (!found.value.id.startsWith(`${team}-`)) {
    return err({
      kind: "refused",
      detail: `the parent ${chosen} is the card ${found.value.id}, which must be a card of team ${team}`,
    });
  }
  return ok({
    project,
    parent: chosen,
    ...(target?.team === undefined ? {} : { team: target.team }),
  });
}

/** Files a new card in the team's backlog. It stays there: moving it is a separate step. */
export async function createCard(
  cache: CardCache,
  open: OpenConnection,
  input: {
    readonly title: string;
    readonly description: string;
    readonly project: string;
    readonly milestone?: string | null;
    readonly kind?: "bug" | "feature";
    readonly priority?: PriorityLevel;
    readonly team?: string;
    readonly parent?: string;
  },
): Promise<Result<CardView, CardError>> {
  // Before any request: a card outside the scope of `owns` is not created.
  const refusal = await resolvedCreationRefusal(
    (item) => cache.store.ownsAllows(open.owns, item),
    open.tracker,
    {
      team:
        input.team ??
        (open.connection.kind === "file"
          ? filePrefix(open.connection.file)
          : (teamOf(open.connection) ?? "")),
      project: input.project,
      milestone: input.milestone ?? null,
    },
  );
  if (refusal !== null) return err({ kind: "refused", detail: refusal });
  const created = await open.tracker.createCard(input);
  if (!created.ok) return err(trackerError(open, created.error));
  return ok(remember(cache, open, created.value));
}

/**
 * Sets the card's milestone (null clears it). The card the tracker returns replaces the
 * cached row, so no stale copy of the card stays.
 */
export async function setCardMilestone(
  cache: CardCache,
  open: OpenConnection,
  id: string,
  name: string | null,
  fallbackProject?: string,
): Promise<Result<CardView, CardError>> {
  const res = await open.tracker.setMilestone(trackerId(id), name, fallbackProject);
  if (!res.ok) return err(trackerError(open, res.error));
  return ok(remember(cache, open, res.value));
}

/**
 * What `editCard` did: the card as the tracker holds it, the text it held before, and
 * whether it went to the backlog.
 */
export type EditedCard = {
  readonly card: CardView;
  readonly before: { readonly title: string; readonly description: string };
  /** The stored text, read back from the tracker after the update. */
  readonly description: string;
  /** True when the stored text equals the submitted text. */
  readonly unchanged: boolean;
  readonly backlogged: boolean;
};

/** The text the tracker stores after an update; it may differ from the text sent (a linked name). Null when it cannot be read. */
async function storedBody(open: OpenConnection, id: string): Promise<string | null> {
  const back = await open.tracker.card(trackerId(id));
  return back.ok ? back.value.description : null;
}

/** Saves the stored text for HQ; the problem line when it cannot be saved or was not read back. */
function saveStored(
  cache: CardCache,
  open: OpenConnection,
  id: string,
  title: string,
  stored: string | null,
): string | null {
  if (stored === null)
    return `the stored text of ${id} could not be read back, so HQ's saved copy is stale; the next read with refresh replaces it`;
  try {
    cache.store.saveCardText({
      card_id: keyIn(open, id),
      connection: open.name,
      title,
      description: stored,
      saved_at: cache.clock.now(),
    });
    return null;
  } catch (e) {
    return `HQ's saved copy of ${id} is stale (${e instanceof Error ? e.message : String(e)}); the next read with refresh replaces it`;
  }
}

/** The refusal of an edit that leaves a card with no post-deploy criterion it had; else null. */
function lastPostDeployRefusal(
  before: readonly CriterionRecord[],
  after: readonly CriterionRecord[],
): string | null {
  if (verifierCriteria(before).length === 0 || verifierCriteria(after).length > 0) return null;
  return "devd card edit: refused: the edit removes the card's last post-deploy criterion; keep it and add a pre-merge real run beside it";
}

/** The refusal of a new text: criteria that do not validate, or a dropped last post-deploy criterion. */
function editRefusal(before: string, after: string): string | null {
  const read = readCriteria(after);
  if (!read.ok)
    return `devd card edit: refused: the text has a ${describeCriteriaError(read.error)}`;
  return lastPostDeployRefusal(draftRecords(before), read.value);
}

/**
 * Replaces the card's text (and its title when given), saves the new text for HQ, and moves a
 * card in the ready state to the backlog. A done card is refused. The `refused` error
 * says what was already changed when a later step failed.
 */
export async function editCard(
  cache: CardCache,
  open: OpenConnection,
  id: string,
  input: { readonly title?: string; readonly description: string },
  /** True for a correction of a live check by its building Engineer: the card keeps its stage and its spec PASS. */
  keepReview?: boolean,
): Promise<Result<EditedCard, CardError>> {
  const before = await open.tracker.card(trackerId(id));
  if (!before.ok) return err(trackerError(open, before.error));
  if (isClosedState(open, before.value.state)) {
    const word = before.value.state.name === open.connection.states.done ? "done" : "canceled";
    return err({ kind: "refused", detail: `${id} is ${word}; its text is not edited` });
  }
  const refusal = editRefusal(before.value.description, input.description);
  if (refusal !== null) return err({ kind: "refused", detail: refusal });
  const prior = { title: before.value.title, description: before.value.description };
  const wasReady = movesToBacklog(open, before.value.state.name, keepReview === true);
  const wasPassed = passedBefore(cache, keyIn(open, id), keepReview === true);
  const updated = await open.tracker.updateCard(trackerId(id), input);
  if (!updated.ok) return err(trackerError(open, updated.error));
  const { description: reply, ...held } = updated.value;
  // The tracker may rewrite the text (for example, link a bare name): the stored text is the
  // one to review, so read it back. Without it, nothing is saved or claimed as stored.
  const stored = await storedBody(open, id);
  const description = stored ?? reply;
  const unchanged = stored !== null && stored === input.description;
  let view = remember(cache, open, held);
  const problem = saveStored(cache, open, id, held.title, stored);
  keepSpecPass(cache, keyIn(open, id), wasPassed, problem);
  if (!wasReady) {
    return problem === null
      ? ok({ card: view, before: prior, description, unchanged, backlogged: false })
      : err({ kind: "refused", detail: problem });
  }
  const moved = await moveToBacklog(cache, open, id);
  if (!moved.ok) {
    const why = `the text of ${id} changed and the card is still ready: ${describeCardError(moved.error)}`;
    return err({ kind: "refused", detail: problem === null ? why : `${why}; also, ${problem}` });
  }
  view = moved.value;
  return problem === null
    ? ok({ card: view, before: prior, description, unchanged, backlogged: true })
    : err({ kind: "refused", detail: `${id} is in the backlog now; ${problem}` });
}

/** True when an edit of a card in this state moves it to Backlog: a ready card, but not after a correction of a live check. */
function movesToBacklog(open: OpenConnection, state: string, correction: boolean): boolean {
  return !correction && state === open.connection.states.ready;
}

/** True when a correction of a live check starts from a text whose spec review passed. */
function passedBefore(cache: CardCache, key: string, correction: boolean): boolean {
  return correction && cache.store.specPassed(key);
}

/** A correction of a live check keeps the PASS of the text review: the PASS goes to the new text revision. */
function keepSpecPass(cache: CardCache, key: string, keep: boolean, problem: string | null): void {
  const rev = keep && problem === null ? cache.store.cardState(key)?.text_rev : undefined;
  if (rev !== undefined) cache.store.applySpecVerdict(key, rev, "PASS");
}

async function moveToBacklog(
  cache: CardCache,
  open: OpenConnection,
  id: string,
): Promise<Result<CardView, CardError>> {
  const states = await open.tracker.states();
  if (!states.ok) return err(trackerError(open, states.error));
  const target = await stateIdOfCard(open, states.value, "backlog", id);
  if (!target.ok) return target;
  // devd's own stage first, as every other move to Backlog does: the stored stage is the truth.
  const key = keyIn(open, id);
  if (cache.readOnly !== true)
    cache.store.setCardStage(key, cache.store.cardStage(key), "backlog", "card-edit", {
      connection: open.name,
    });
  // The record stands even if the tracker write or the text save fails after it: a spec PASS of
  // the stored text still returns the card to Todo.
  if (cache.readOnly !== true)
    recordEditBacklog(cache.store, key, { connection: open.name, project: open.devdProject });
  const moved = await open.tracker.setState(trackerId(id), target.value);
  if (!moved.ok) return err(trackerError(open, moved.error));
  if (cache.readOnly !== true) cache.store.setWrittenStage(key, "backlog");
  return ok(remember(cache, open, moved.value));
}

export async function commentCard(
  open: OpenConnection,
  id: string,
  body: string,
): Promise<Result<string, CardError>> {
  const res = await open.tracker.comment(trackerId(id), body);
  return res.ok ? res : err(trackerError(open, res.error));
}
