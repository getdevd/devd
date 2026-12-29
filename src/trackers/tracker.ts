import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import type { Connection } from "../core/config.ts";
import type { LinearId } from "../core/ids.ts";
import { assertNever, type Result } from "../core/result.ts";

/** A workflow state of the connection's team, as the tracker names it. */
export type TrackerState = {
  readonly id: string;
  readonly name: string;
  /** Linear's workflow type: backlog, unstarted, started, completed or canceled. */
  readonly type?: string;
  /** The key of the team that owns the state; set only when the project lists several teams. */
  readonly team?: string;
};

/**
 * The workflow types that close a card. Linear's types are triage, backlog, unstarted, started,
 * completed, canceled and duplicate.
 */
export const CLOSED_TYPES: readonly string[] = ["completed", "canceled", "duplicate"];

/** True when the tracker's workflow type closes a card. */
export function isClosedType(type: string | undefined): boolean {
  return type !== undefined && CLOSED_TYPES.includes(type);
}

/** One card as the tracker holds it now. The tracker is the authority on every field. */
export type TrackerCard = {
  readonly id: LinearId;
  readonly title: string;
  readonly state: TrackerState;
  readonly url: string;
  /** When the card last entered a started state, in ms since the epoch; unset when unknown. */
  readonly startedAt?: number;
  /** The tracker's own order key. A lower rank comes first. */
  readonly rank: number;
  /** Linear's number: 1 Urgent, 2 High, 3 Medium, 4 Low, 0 no priority. */
  readonly priority: number;
  /** The cards that block this one, and whether each is in a completed state. */
  readonly blockedBy: readonly TrackerBlocker[];
  /** False when the tracker has more blockers than were read. */
  readonly blockersComplete: boolean;
  /** The name of the card's project milestone; null when it has none or no project. */
  readonly milestone: string | null;
  /** The id of the card's project milestone; null when it has none; unset when the tracker did not say. */
  readonly milestoneId?: string | null;
  /** The name of the card's tracker project; null when it has none. */
  readonly project: string | null;
  /** When the card was created, in ms since the epoch; 0 when the tracker did not say. */
  readonly createdAt: number;
  /** When the tracker says the card last changed, in ms since the epoch; unset or 0 when unknown. */
  readonly updatedAt?: number;
  /** The `sortOrder` of the card's project milestone; null when it has none. */
  readonly milestoneOrder: number | null;
  /** From the card's labels; null when it has neither a bug nor a feature label. */
  readonly kind: "bug" | "feature" | null;
  /** The names of the card's labels; unset when the tracker did not say. */
  readonly labels?: readonly string[];
  /** The id of the card's tracker project; null when it has none. */
  readonly projectId: string | null;
  /** The card's parent epic; unset when it has none. */
  readonly parent?: LinearId;
  /** The cards this one blocks. */
  readonly blocks: readonly TrackerBlocked[];
  /** False when the tracker has more blocked cards than were read. */
  readonly blocksComplete: boolean;
};

/** A card that this card blocks. */
export type TrackerBlocked = {
  readonly id: LinearId;
  /** False when the blocked card is in a completed or canceled state. */
  readonly open: boolean;
  /** True when the blocked card is in a started state. */
  readonly started: boolean;
};

/** One project of the workspace, as the tracker names it. */
export type TrackerProject = {
  readonly id: string;
  readonly name: string;
  readonly url: string;
};

/** One milestone of a project. A lower `sortOrder` comes first. */
export type TrackerMilestone = {
  readonly id: string;
  readonly name: string;
  readonly sortOrder: number;
};

/** A card's priority level, as the TL names it. Linear numbers them 0 to 4 in this order. */
export const PriorityLevel = z.enum(["none", "urgent", "high", "medium", "low"]);
export type PriorityLevel = z.infer<typeof PriorityLevel>;
export const PRIORITY_LEVELS = PriorityLevel.options;

/** A card that blocks another, with the name of its workflow state. */
export type BaseCard = { readonly id: LinearId; readonly state: string };

export type TrackerBlocker = {
  readonly id: LinearId;
  /** True when the blocker is in a completed or canceled state. */
  readonly done: boolean;
  /** True when the blocker is in a canceled state. */
  readonly canceled?: boolean;
};

/** The id and tracker update time of each card of a listing, and the pages read for it. */
export type CardTimes = {
  readonly cards: { id: string; updatedAt: number }[];
  readonly pages: number;
};

/** One card with its description and its comment bodies: what a single-card read returns. */
export type TrackerCardDetail = TrackerCard & {
  readonly description: string;
  readonly comments: readonly string[];
  /** The tracker's id of each comment, in the order of `comments`. */
  readonly commentIds: readonly string[];
  /** When the tracker last changed the card (epoch ms); 0 when the source does not say. */
  readonly updatedAt: number;
  /** The source omitted project membership entirely. Explicit null means an unassigned card. */
  readonly projectMissing?: true;
};

/**
 * A failed call. `noCard` is set only by a tracker that guarantees a failed `createCard` made no
 * card; any other failure may have landed.
 */
/** A tracker document, as read. */
export type TrackerDocument = {
  readonly title: string;
  readonly content: string;
  readonly updatedAt: string;
};

export type TrackerError =
  | { readonly kind: "not-found"; readonly id: LinearId }
  | {
      readonly kind: "out-of-scope";
      readonly id: string;
      readonly action: string;
      readonly detail: string;
      /** Set when the refusal came before any request, so no card was made. */
      readonly noCard?: true;
    }
  | { readonly kind: "request-failed"; readonly detail: string; readonly noCard?: true }
  | { readonly kind: "bad-response"; readonly detail: string; readonly noCard?: true };

/** What a refused tracker write was. */
export type WriteAction =
  | "move"
  | "comment"
  | "update"
  | "priority"
  | "milestone"
  | "relation"
  | "blocker"
  | "create";

/** The state type a created card goes in: the team's `unstarted` state for `todo`, else the backlog. */
export const createStateType = (state: "todo" | undefined): "unstarted" | "backlog" =>
  state === "todo" ? "unstarted" : "backlog";

export function describeTrackerError(error: TrackerError): string {
  switch (error.kind) {
    case "not-found":
      return `card ${error.id} not found`;
    case "out-of-scope":
      return error.detail;
    case "request-failed":
      return `request failed: ${error.detail}`;
    case "bad-response":
      return `unexpected response: ${error.detail}`;
    default:
      return assertNever(error);
  }
}

/**
 * The adapter for one connection: one workspace and one team. Linear is the only
 * implementation in 1.5. Every call goes to the tracker; nothing here caches.
 */
/** The tracker project a card sits in. */
export interface CardProject {
  readonly id: string;
  readonly name: string;
}

export interface Tracker {
  /**
   * Only on a tracker behind the scope check: reads the item now and answers whether devd may
   * write `action` to it, with the refusal and its event when it may not. It sends no write.
   */
  allowsWrite?(id: LinearId, action: WriteAction): Promise<Result<void, TrackerError>>;
  /** The name of the user the credential acts as, and which credential kind sent the read. */
  viewer?(): Promise<Result<{ name: string; credential: "app" | "api-key" }, TrackerError>>;
  /**
   * The team's workflow states, or with `team` the states of that one team, each tagged with
   * the team key. A team the project does not list can be asked for by key.
   */
  states(team?: string): Promise<Result<TrackerState[], TrackerError>>;
  card(id: LinearId): Promise<Result<TrackerCardDetail, TrackerError>>;
  /** Every project of the workspace, not only the team's. */
  projects(): Promise<Result<TrackerProject[], TrackerError>>;
  /** Every milestone of the project with this id, lowest `sortOrder` first. */
  milestones(projectId: string): Promise<Result<TrackerMilestone[], TrackerError>>;
  /** The milestones of the project with this id that still have an open card, lowest `sortOrder` first. */
  openMilestones(projectId: string): Promise<Result<TrackerMilestone[], TrackerError>>;
  /** Creates a milestone in the project with this id and returns it. */
  createMilestone(
    projectId: string,
    name: string,
    sortOrder: number,
  ): Promise<Result<TrackerMilestone, TrackerError>>;
  /** Changes the name or the order of a milestone, only the fields given, and returns it. */
  updateMilestone(
    milestoneId: string,
    change: { name?: string; sortOrder?: number },
  ): Promise<Result<TrackerMilestone, TrackerError>>;
  /**
   * The team's cards whose state is one of `stateIds`, read through all pages. With
   * `updatedSince` (epoch ms), only the cards updated after that time.
   */
  cardsInStates(
    stateIds: readonly string[],
    updatedSince?: number,
  ): Promise<Result<TrackerCard[], TrackerError>>;
  /**
   * The id and the tracker update time (epoch ms) of every card in `stateIds`, read through all
   * pages of `pageSize` cards (default: the largest page), with the number of page requests that
   * succeeded. It reads no card one by one. A failed page fails the whole read.
   */
  openCardTimes?(
    stateIds: readonly string[],
    pageSize?: number,
  ): Promise<Result<CardTimes, TrackerError>>;
  /**
   * The ids among `ids` of the team's cards whose state is `doneStateId`, read in requests
   * of at most 250 issue numbers.
   */
  doneAmong?(
    ids: readonly LinearId[],
    doneStateId?: string,
  ): Promise<Result<LinearId[], TrackerError>>;
  /**
   * The card as the open read this process keeps holds it (see shared-reads.ts): null when
   * that read does not hold it, undefined when no open read is kept. It sends no request.
   */
  openCard?(id: LinearId): Promise<TrackerCard | null | undefined>;
  /**
   * Every card of the project with this id, in any state and any team, read through all
   * pages. A failed page fails the whole read.
   */
  cardsOfProject(projectId: string): Promise<Result<TrackerCard[], TrackerError>>;
  /** The id and name of the card's tracker project, or null when it has none. */
  cardProject(id: LinearId): Promise<Result<CardProject | null, TrackerError>>;
  /**
   * The cards that block this card, each with its state name, read through all pages. A
   * failed page fails the whole read.
   */
  blockedBy(id: LinearId): Promise<Result<BaseCard[], TrackerError>>;
  /** Reads one tracker document by id: its title, content and updatedAt. */
  document(id: string): Promise<Result<TrackerDocument, TrackerError>>;
  /** True when the card has at least one sub-issue. */
  hasSubIssues(id: LinearId): Promise<Result<boolean, TrackerError>>;
  /** Sets the card's priority. It changes no other field, and not the card's rank. */
  setPriority(id: LinearId, level: PriorityLevel): Promise<Result<void, TrackerError>>;
  /**
   * Makes card `id` block card `other`. "unchanged" when that link exists already; an
   * unknown card or a failed read changes nothing.
   */
  addBlocks(id: LinearId, other: LinearId): Promise<Result<"written" | "unchanged", TrackerError>>;
  /** Removes the link where `id` blocks `other`; "unchanged" when there is none. */
  removeBlocks(
    id: LinearId,
    other: LinearId,
  ): Promise<Result<"written" | "unchanged", TrackerError>>;
  /** Posts a comment and returns the tracker's id of it. */
  comment(id: LinearId, body: string): Promise<Result<string, TrackerError>>;
  /** Moves the card to `stateId` and returns the card as the tracker now holds it. */
  setState(id: LinearId, stateId: string): Promise<Result<TrackerCard, TrackerError>>;
  /**
   * Sets the card's project milestone to the one named `name` (exact match, in the card's
   * own project), or clears it with null. An unknown or ambiguous name is an error and
   * changes nothing. A card with no project is first put in `fallbackProject` (in the same
   * update); without one it is an error.
   */
  setMilestone(
    id: LinearId,
    name: string | null,
    fallbackProject?: string,
  ): Promise<Result<TrackerCard, TrackerError>>;
  /**
   * Creates a card in the connection's team, in the team's backlog state, in the named
   * project and (when given) its milestone. An unknown project or milestone is an error
   * and creates nothing.
   */
  createCard(input: {
    title: string;
    description: string;
    project: string;
    milestone?: string | null;
    /** The card's type, filed as the label named Bug or Feature. */
    kind?: "bug" | "feature";
    /** The card's priority level, filed as Linear's number. */
    priority?: PriorityLevel;
    /** The key of the team to create in: one the project lists. Default: the connection's team. */
    team?: string;
    /** The id of the card that is this card's parent. */
    parent?: string;
    /** The state to create in: `todo` (the team's unstarted state); default the backlog. */
    state?: "todo";
  }): Promise<Result<TrackerCard, TrackerError>>;
  /**
   * Replaces the card's description, and its title when `title` is given. Returns the card
   * as the tracker now holds it, with its description.
   */
  updateCard(
    id: LinearId,
    input: { title?: string; description: string },
  ): Promise<Result<TrackerCard & { readonly description: string }, TrackerError>>;
}

/** Builds the adapter for a named connection. The key is passed in, never stored. */
/**
 * How the key of a tracker was found. `reread` returns the key the source holds now, or null;
 * a tracker calls it once when a request fails with "Authentication required".
 */
type KeyOrigin = {
  readonly from?: "env" | "poll" | "key-file" | null;
  readonly reread?: () => string | null;
};

/** What a credential answers for one call: the secret to send, and which kind it is. */
export type CredentialAnswer = {
  readonly secret: string;
  readonly kind: "app" | "api-key";
  /** Set when the app token request failed and the API key answers instead. */
  readonly tokenFailure?: { readonly status: number | null };
};

/**
 * The credential holder of a connection: its API key, its app values when present, and the
 * current access token. `current` answers the token (or the API key); `refresh` fetches a
 * new token once; when it cannot, it answers the API key with the failure. `secrets` lists every value to redact.
 */
export type Credential = {
  readonly apiKey: string;
  current(clock?: Clock): Promise<CredentialAnswer>;
  /** The answer when no request is needed to give it (a key, or a fresh token); else null. */
  ready(clock?: Clock): CredentialAnswer | null;
  refresh(clock?: Clock): Promise<CredentialAnswer | null>;
  secrets(): readonly string[];
};

/** A holder that answers only this API key. */
export const keyCredential = (apiKey: string): Credential => ({
  apiKey,
  current: async () => ({ secret: apiKey, kind: "api-key" }),
  ready: () => ({ secret: apiKey, kind: "api-key" }),
  refresh: async () => null,
  secrets: () => (apiKey === "" ? [] : [apiKey]),
});

/** A bare string is an API key; a caller that holds no app values may pass one. */
export const asCredential = (value: Credential | string): Credential =>
  typeof value === "string" ? keyCredential(value) : value;

export type TrackerFactory = (
  name: string,
  connection: Connection,
  credential: Credential | string,
  origin?: KeyOrigin,
) => Tracker;

/** The error text for a milestone name the project does not have. */
export function unknownMilestoneDetail(name: string, available: readonly string[]): string {
  return `no milestone named "${name}"; available: ${available.join(", ") || "none"}`;
}
