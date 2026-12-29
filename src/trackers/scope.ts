import { bareIdCompat } from "../core/card-namespaces.ts";
import type { Owns } from "../core/config.ts";
import { teamOf } from "../core/config.ts";
import { cardKey, LinearId } from "../core/ids.ts";
import { err, ok, type Result } from "../core/result.ts";
import { inScope, type ScopeItem } from "../core/scope.ts";
import type { Store } from "../core/store.ts";
import { filePrefix } from "./file.ts";
import type { Tracker, TrackerCard, TrackerError, TrackerFactory, WriteAction } from "./tracker.ts";

export type { WriteAction };

/** Where the refusal event goes. */
export type EventSink = (kind: string, data: { card: string; action: string }) => void;

/** The refused-event kind. */
const WRITE_REFUSED = "tracker.write-refused";

/**
 * The record of refused writes: one `tracker.write-refused` event per item and action for the life
 * of the log, which is one process (each tick pass is a new one).
 */
export interface RefusalLog {
  refused(key: string, action: WriteAction): void;
}

function refusalLog(sink: EventSink): RefusalLog {
  const seen = new Set<string>();
  return {
    refused(key, action) {
      const once = `${key} ${action}`;
      if (seen.has(once)) return;
      seen.add(once);
      sink(WRITE_REFUSED, { card: key, action });
    },
  };
}

/** A sink over a store that opens on first use; a store that cannot open (a worker) drops the event. */
export function lazyEvents(open: () => Store | null): EventSink {
  let store: Store | null | undefined;
  return (kind, data) => {
    if (store === undefined) store = open();
    store?.appendEvent(kind, data);
  };
}

const logs = new WeakMap<object, RefusalLog>();

/** The one log of a store for the whole process. */
export function refusalLogOf(store: Pick<Store, "appendEvent">): RefusalLog {
  let log = logs.get(store);
  if (log === undefined) {
    log = refusalLog((kind, data) => store.appendEvent(kind, data));
    logs.set(store, log);
  }
  return log;
}

/** The item of a card as the scope rule reads it. */
export function itemOf(
  card: Pick<TrackerCard, "id" | "project" | "projectId" | "milestone" | "milestoneId" | "labels">,
): ScopeItem {
  return {
    id: card.id,
    project: card.project,
    projectId: card.projectId,
    milestone: card.milestone,
    milestoneId: card.milestoneId ?? null,
    labels: card.labels ?? [],
  };
}

const outOfScopeText = (key: string, action: WriteAction): string =>
  `${key} is not in the scope of the project's owns setting: ${action} refused; a person changes it in the tracker`;

/** The error of a refused write. */
function outOfScope(key: string, action: WriteAction): TrackerError {
  return { kind: "out-of-scope", id: key, action, detail: outOfScopeText(key, action) };
}

/** The refusal of a stage move, in the shape of a card error. */
export function outOfScopeRefusal(
  key: string,
  action: WriteAction,
): { kind: "refused"; detail: string } {
  return { kind: "refused", detail: outOfScopeText(key, action) };
}

/** The refusal text of a card that would be created outside the scope, else null. */
function creationRefusal(
  allows: (item: ScopeItem) => boolean,
  target: { team: string; project: string; milestone?: string | null },
): string | null {
  const item: ScopeItem = {
    id: `${target.team}-0`,
    project: target.project,
    projectId: target.project,
    milestone: target.milestone ?? null,
    milestoneId: target.milestone ?? null,
    labels: [],
  };
  if (allows(item)) return null;
  return `a card in team ${target.team}, project ${target.project}${target.milestone == null ? "" : `, milestone ${target.milestone}`} is outside the scope of owns, so it is not created: change one of card_team, card_project or owns`;
}

/** True when every milestone of the project that the target names, with the real ids, is in scope. */
async function projectAllows(
  allows: (item: ScopeItem) => boolean,
  tracker: Pick<Tracker, "milestones">,
  project: { id: string; name: string },
  target: { team: string; milestone?: string | null },
): Promise<boolean> {
  const milestone = target.milestone ?? null;
  let milestoneIds: (string | null)[] = [null];
  if (milestone !== null) {
    const held = await tracker.milestones(project.id);
    if (!held.ok) return false;
    milestoneIds = held.value.filter((m) => m.name === milestone).map((m) => m.id);
    if (milestoneIds.length === 0) return false;
  }
  return milestoneIds.every((milestoneId) =>
    allows({
      id: `${target.team}-0`,
      project: project.name,
      projectId: project.id,
      milestone,
      milestoneId,
      labels: [],
    }),
  );
}

/**
 * `creationRefusal` first, on the names. Only after a refusal, the project and milestone names
 * are resolved to ids with the tracker's reads and the check runs again on the real ids. The
 * creation is allowed only when every project that the name matches (the tracker picks one of
 * them) is in scope. A name the tracker does not hold stays refused.
 */
export async function resolvedCreationRefusal(
  allows: (item: ScopeItem) => boolean,
  tracker: Pick<Tracker, "projects" | "milestones">,
  target: { team: string; project: string; milestone?: string | null },
): Promise<string | null> {
  const refusal = creationRefusal(allows, target);
  if (refusal === null) return null;
  const projects = await tracker.projects();
  if (!projects.ok) return refusal;
  const named = projects.value.filter((p) => p.name === target.project || p.id === target.project);
  if (named.length === 0) return refusal;
  for (const project of named) {
    if (!(await projectAllows(allows, tracker, project, target))) return refusal;
  }
  return null;
}

/** The methods of `Tracker` that read, and the ones that write an item; the guard test holds both lists. */
export const READ_METHODS: readonly string[] = [
  "viewer",
  "states",
  "card",
  "projects",
  "milestones",
  "openMilestones",
  "cardsInStates",
  "openCardTimes",
  "doneAmong",
  "openCard",
  "cardsOfProject",
  "cardProject",
  "blockedBy",
  "document",
  "hasSubIssues",
];
export const WRITE_METHODS: readonly string[] = [
  "setPriority",
  "addBlocks",
  "removeBlocks",
  "comment",
  "setState",
  "setMilestone",
  "createCard",
  "updateCard",
];
/** Writes of a tracker project's milestones: no item, so no item scope. */
export const PROJECT_WRITE_METHODS: readonly string[] = ["createMilestone", "updateMilestone"];

export type ScopeOptions = {
  readonly owns: Owns | undefined;
  readonly log: RefusalLog;
  /** The key of the connection's team: a card created with no team goes there. */
  readonly team: () => string;
  /** The key devd stores an item under; default: the id. */
  readonly keyOf?: (id: string) => string;
};

/**
 * The write check of the tracker layer. Every write of an item reads the item from the tracker in
 * the same call, just before the write, and goes on only when `inScope` holds. A refused write
 * sends no request and writes one `tracker.write-refused` event. Nothing is stored or cached, so
 * an item that was moved in the tracker changes scope at once. A read is never refused.
 */
export function scopeTracker(inner: Tracker, options: ScopeOptions): Tracker {
  const keyOf = options.keyOf ?? ((id: string) => id);
  const allow = async (id: string, action: WriteAction): Promise<Result<void, TrackerError>> => {
    const read = await inner.card(LinearId.parse(id));
    if (!read.ok) return read;
    if (inScope(options.owns, itemOf(read.value))) return ok(undefined);
    options.log.refused(keyOf(id), action);
    return err(outOfScope(keyOf(id), action));
  };
  const guarded =
    (action: WriteAction, ids: (args: unknown[]) => string[], method: string) =>
    async (...args: unknown[]) => {
      for (const id of ids(args)) {
        const allowed = await allow(id, action);
        if (!allowed.ok) return allowed;
      }
      return Reflect.apply(Reflect.get(inner, method), inner, args);
    };
  const first = (args: unknown[]) => [String(args[0])];
  const both = (args: unknown[]) => [String(args[0]), String(args[1])];
  const overrides: Record<string, (...args: never[]) => unknown> = {
    allowsWrite: (id: string, action: WriteAction) => allow(id, action),
    setPriority: guarded("priority", first, "setPriority"),
    addBlocks: guarded("relation", both, "addBlocks"),
    removeBlocks: guarded("relation", both, "removeBlocks"),
    comment: guarded("comment", first, "comment"),
    setState: guarded("move", first, "setState"),
    setMilestone: guarded("milestone", first, "setMilestone"),
    updateCard: guarded("update", first, "updateCard"),
    async createCard(input: Parameters<Tracker["createCard"]>[0]) {
      const team = input.team ?? options.team();
      const refusal = await resolvedCreationRefusal((item) => inScope(options.owns, item), inner, {
        team,
        project: input.project,
        milestone: input.milestone ?? null,
      });
      if (refusal !== null) {
        options.log.refused(`${team}-new`, "create");
        return err({
          kind: "out-of-scope",
          id: `${team}-new`,
          action: "create",
          detail: refusal,
          noCard: true,
        });
      }
      return inner.createCard(input);
    },
  };
  return new Proxy(inner, {
    get(target, prop) {
      if (typeof prop === "string" && Object.hasOwn(overrides, prop)) return overrides[prop];
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * A factory whose trackers check every write against the `owns` of the connection (the project's
 * setting, merged in by `selectConnection`). Refusals go to `sink`.
 */
export function scopedFactory(inner: TrackerFactory, sink: EventSink): TrackerFactory {
  const log = refusalLog(sink);
  return (name, connection, credential, origin) =>
    scopeTracker(inner(name, connection, credential, origin), {
      owns: connection.owns,
      log,
      team: () =>
        connection.kind === "file" ? filePrefix(connection.file) : (teamOf(connection) ?? ""),
      keyOf: (id) =>
        connection.kind === "linear" && !bareIdCompat() ? cardKey(connection.workspace, id) : id,
    });
}
