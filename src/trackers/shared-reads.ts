import type { Config, Connection } from "../core/config.ts";
import type { LinearId } from "../core/ids.ts";
import { ok, type Result } from "../core/result.ts";
import { isClosedState, openConnection } from "./cards.ts";
import { inListMarks, inTrackerMethod, isLiveRead } from "./request-timing.ts";
import type {
  Tracker,
  TrackerCard,
  TrackerCardDetail,
  TrackerError,
  TrackerFactory,
  TrackerMilestone,
  TrackerProject,
  TrackerState,
} from "./tracker.ts";

/**
 * The kept answers of one connection, and the reads in flight. A card write drops the card
 * lists, the card reads and the open milestones (`list` scope); a milestone write drops
 * everything. `states` and `projects` survive a card write.
 */
class Answers {
  /** Grows at each write: a list read that started before the write keeps nothing. */
  gen = 0;
  /** Grows at a milestone write: a `states` or `projects` read from before keeps nothing. */
  baseGen = 0;
  states: TrackerState[] | undefined;
  projects: TrackerProject[] | undefined;
  readonly milestones = new Map<string, TrackerMilestone[]>();
  /** The one read of the team's open states, in the order the tracker gave it. */
  open: readonly TrackerCard[] | undefined;
  /** Other reads, by their set of state ids and, for a filtered read, its time. */
  readonly sets = new Map<string, TrackerCard[]>();
  /** The single card reads, by card id. */
  readonly cards = new Map<string, TrackerCardDetail>();
  /** The reads that were sent and have not answered: a second caller joins them. */
  readonly statesFlight = new Map<string, Promise<Result<TrackerState[], TrackerError>>>();
  readonly projectsFlight = new Map<string, Promise<Result<TrackerProject[], TrackerError>>>();
  readonly milestoneFlights = new Map<string, Promise<Result<TrackerMilestone[], TrackerError>>>();
  readonly openFlight = new Map<string, Promise<Result<readonly TrackerCard[], TrackerError>>>();
  readonly setFlights = new Map<string, Promise<Result<TrackerCard[], TrackerError>>>();
  readonly cardFlights = new Map<string, Promise<Result<TrackerCardDetail, TrackerError>>>();

  /** A card write: the answers a card move or create can change. */
  dropCards(): void {
    this.gen++;
    this.milestones.clear();
    this.open = undefined;
    this.sets.clear();
    this.cards.clear();
    this.milestoneFlights.clear();
    this.openFlight.clear();
    this.setFlights.clear();
    this.cardFlights.clear();
  }

  /** A milestone write: every answer. */
  drop(): void {
    this.dropCards();
    this.baseGen++;
    this.states = undefined;
    this.projects = undefined;
    this.statesFlight.clear();
    this.projectsFlight.clear();
  }
}

type Scope = "base" | "list";

/**
 * Answers a read from `known`, else from the same read already in flight, else sends it.
 * A successful answer is kept only when no write of its scope came after the send.
 */
function shareRead<T>(
  answers: Answers,
  scope: Scope,
  flights: Map<string, Promise<Result<T, TrackerError>>>,
  key: string,
  known: () => T | undefined,
  read: () => Promise<Result<T, TrackerError>>,
  keep: (value: T) => void,
): Promise<Result<T, TrackerError>> {
  const have = known();
  if (have !== undefined) return Promise.resolve(ok(have));
  const flying = flights.get(key);
  if (flying !== undefined) return flying;
  const genOf = () => (scope === "base" ? answers.baseGen : answers.gen);
  const gen = genOf();
  let sent: Promise<Result<T, TrackerError>> | undefined;
  sent = (async () => {
    try {
      const res = await Promise.resolve().then(read);
      if (res.ok && gen === genOf()) keep(res.value);
      return res;
    } finally {
      if (flights.get(key) === sent) flights.delete(key);
    }
  })();
  flights.set(key, sent);
  return sent;
}

/**
 * Starts the first reads of every connection of the projects together: `states`, then the
 * read of open states. A read that fails keeps nothing and is sent again by its caller.
 * `factory` is the shared factory, so the answers wait there for the stages.
 */
export async function warmConnections(
  config: Config,
  env: Readonly<Record<string, string | undefined>>,
  factory: TrackerFactory,
): Promise<void> {
  const seen = new Set<string>();
  const starts: Promise<unknown>[] = [];
  for (const project of Object.keys(config.projects ?? {})) {
    // A connection that cannot be opened here is opened, and fails, in the stage that needs it.
    let open: ReturnType<typeof openConnection>;
    try {
      open = openConnection(config, project, env, factory);
    } catch {
      continue;
    }
    if (!open.ok || seen.has(open.value.name)) continue;
    seen.add(open.value.name);
    const { tracker, connection } = open.value;
    starts.push(
      (async () => {
        const states = await tracker.states();
        if (!states.ok) return;
        const ids = states.value.filter((s) => !isClosedState({ connection }, s)).map((s) => s.id);
        await tracker.cardsInStates(ids);
      })().catch(() => undefined),
    );
  }
  await Promise.all(starts);
}

/**
 * The factory for one `devd poll` process: each tracker it makes for the same connection
 * shares one set of answers. `states`, `projects` and `openMilestones` of a project id are
 * answered from the first successful read. `cardsInStates` of open states (every state of
 * the team but done and canceled) is answered from one read of all open states, filtered.
 * Any other `cardsInStates` is answered from an earlier read of the same set of ids and the
 * same `updatedSince`; a read with `updatedSince` never answers or fills an unfiltered read.
 * A write through any of them drops the answers of the connection before it returns. A
 * failed read keeps nothing.
 */
export function sharedReads(factory: TrackerFactory): TrackerFactory {
  const byConnection = new Map<string, Answers>();
  return (name, connection, credential, origin) => {
    let answers = byConnection.get(name);
    if (answers === undefined) {
      answers = new Answers();
      byConnection.set(name, answers);
    }
    return shared(factory(name, connection, credential, origin), connection, answers);
  };
}

function shared(inner: Tracker, connection: Connection, answers: Answers): Tracker {
  const statesRead = () =>
    shareRead(
      answers,
      "base",
      answers.statesFlight,
      "states",
      () => answers.states,
      () => inner.states(),
      (v) => {
        answers.states = v;
      },
    );
  /** Marks a list request for the log: whether its set holds closed states and is a changed query. */
  const marked = <T>(
    ids: readonly string[],
    updatedSince: number | undefined,
    body: () => T,
  ): T => {
    const closed = new Set(
      (answers.states ?? []).filter((s) => isClosedState({ connection }, s)).map((s) => s.id),
    );
    const known = answers.states !== undefined;
    return inListMarks(
      { closed: !known || ids.some((id) => closed.has(id)), since: updatedSince !== undefined },
      body,
    );
  };
  /** A read that is not of open states only, or is filtered: answered from the same read. */
  const sameSet = (
    ids: readonly string[],
    updatedSince: number | undefined,
  ): Promise<Result<TrackerCard[], TrackerError>> => {
    const key = [...[...new Set(ids)].sort(), `@${updatedSince ?? ""}`].join("\n");
    return shareRead(
      answers,
      "list",
      answers.setFlights,
      `set:${key}`,
      () => answers.sets.get(key),
      () => marked(ids, updatedSince, () => inner.cardsInStates(ids, updatedSince)),
      (cards) => {
        answers.sets.set(key, cards);
      },
    );
  };

  const cardsInStates = async (
    ids: readonly string[],
    updatedSince?: number,
  ): Promise<Result<TrackerCard[], TrackerError>> => {
    // The states come first, so the log can say whether the set holds closed states.
    await statesRead();
    const states = answers.states;
    const openIds = states?.filter((s) => !isClosedState({ connection }, s)).map((s) => s.id) ?? [];
    const openSet = new Set(openIds);
    if (states === undefined || updatedSince !== undefined || !ids.every((id) => openSet.has(id)))
      return sameSet(ids, updatedSince);
    const res = await shareRead<readonly TrackerCard[]>(
      answers,
      "list",
      answers.openFlight,
      "open",
      () => answers.open,
      () => marked(openIds, undefined, () => inner.cardsInStates(openIds)),
      (cards) => {
        answers.open = cards;
      },
    );
    if (!res.ok) return res;
    const whole = ids.length === openSet.size && new Set(ids).size === openSet.size;
    if (whole) return ok([...res.value]);
    const wanted = new Set(ids);
    return ok(res.value.filter((c) => wanted.has(c.state.id)));
  };

  /** A live read goes to the tracker; its answer replaces the kept one when no write came between. */
  const liveCard = async (id: LinearId): Promise<Result<TrackerCardDetail, TrackerError>> => {
    const gen = answers.gen;
    const res = await inner.card(id);
    if (res.ok && gen === answers.gen) answers.cards.set(id, res.value);
    return res;
  };

  const doneAmong = inner.doneAmong?.bind(inner);
  const openCardTimes = inner.openCardTimes?.bind(inner);

  // Each method runs in its own name, so `trackerCallTimes` counts its requests.
  const read =
    <A extends unknown[], R>(method: string, fn: (...a: A) => Promise<R>) =>
    (...a: A): Promise<R> =>
      inTrackerMethod(method, () => fn(...a));
  // A write drops the answers it can change before it returns, whether it worked or not.
  // A card write keeps `states` and `projects`; a milestone write keeps nothing.
  const writeOf =
    (drop: () => void) =>
    <A extends unknown[], R>(method: string, fn: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      try {
        return await inTrackerMethod(method, () => fn(...a));
      } finally {
        drop();
      }
    };
  const write = writeOf(() => answers.dropCards());
  const milestoneWrite = writeOf(() => answers.drop());

  return {
    states: read("states", (team?: string) =>
      team !== undefined ? inner.states(team) : statesRead(),
    ),
    projects: read("projects", () =>
      shareRead(
        answers,
        "base",
        answers.projectsFlight,
        "projects",
        () => answers.projects,
        () => inner.projects(),
        (v) => {
          answers.projects = v;
        },
      ),
    ),
    openMilestones: read("openMilestones", (projectId: string) =>
      shareRead(
        answers,
        "list",
        answers.milestoneFlights,
        `milestones:${projectId}`,
        () => answers.milestones.get(projectId),
        () => inner.openMilestones(projectId),
        (v) => {
          answers.milestones.set(projectId, v);
        },
      ),
    ),
    cardsInStates: read("cardsInStates", cardsInStates),
    ...(doneAmong === undefined ? {} : { doneAmong: read("doneAmong", doneAmong) }),
    // The audit asks for the whole listing itself: it is never answered from an earlier read.
    ...(openCardTimes === undefined ? {} : { openCardTimes: read("openCardTimes", openCardTimes) }),
    openCard: async (id: LinearId) =>
      answers.open === undefined ? undefined : (answers.open.find((c) => c.id === id) ?? null),
    card: read("card", (id: LinearId) =>
      isLiveRead()
        ? liveCard(id)
        : shareRead(
            answers,
            "list",
            answers.cardFlights,
            `card:${id}`,
            () => answers.cards.get(id),
            () => inner.card(id),
            (v) => {
              answers.cards.set(id, v);
            },
          ),
    ),
    milestones: read("milestones", (projectId) => inner.milestones(projectId)),
    cardsOfProject: read("cardsOfProject", (projectId) => inner.cardsOfProject(projectId)),
    cardProject: read("cardProject", (id) => inner.cardProject(id)),
    blockedBy: read("blockedBy", (id) => inner.blockedBy(id)),
    hasSubIssues: read("hasSubIssues", (id) => inner.hasSubIssues(id)),
    document: (id: string) => inner.document(id),
    createMilestone: milestoneWrite("createMilestone", (projectId, name, sortOrder) =>
      inner.createMilestone(projectId, name, sortOrder),
    ),
    updateMilestone: milestoneWrite("updateMilestone", (id, change) =>
      inner.updateMilestone(id, change),
    ),
    setPriority: write("setPriority", (id, level) => inner.setPriority(id, level)),
    addBlocks: write("addBlocks", (id, other) => inner.addBlocks(id, other)),
    removeBlocks: write("removeBlocks", (id, other) => inner.removeBlocks(id, other)),
    comment: write("comment", (id, body) => inner.comment(id, body)),
    setState: write("setState", (id, stateId) => inner.setState(id, stateId)),
    setMilestone: write("setMilestone", (id, name, fallback) =>
      inner.setMilestone(id, name, fallback),
    ),
    createCard: write("createCard", (input) => inner.createCard(input)),
    updateCard: write("updateCard", (id, input) => inner.updateCard(id, input)),
  };
}
