import { type Clock, systemClock } from "../core/clock.ts";
import { LinearId } from "../core/ids.ts";
import { err, ok, type Result } from "../core/result.ts";
import {
  type BaseCard,
  type CardProject,
  type CardTimes,
  createStateType,
  isClosedType,
  PRIORITY_LEVELS,
  type PriorityLevel,
  type Tracker,
  type TrackerBlocked,
  type TrackerBlocker,
  type TrackerCard,
  type TrackerCardDetail,
  type TrackerDocument,
  type TrackerError,
  type TrackerMilestone,
  type TrackerProject,
  type TrackerState,
} from "./tracker.ts";

/** The optional fields of a card that `put` and the file tracker set. */
/** The ids a card carries: its project and its milestone. */
function idFields(extra: CardExtra): { projectId: string | null; milestoneId: string | null } {
  return { projectId: extra.projectId ?? null, milestoneId: extra.milestoneId ?? null };
}

export type CardExtra = {
  rank?: number;
  /** Linear's number, 0 to 4; 0 (the default) is no priority. */
  priority?: number;
  blockedBy?: readonly TrackerBlocker[];
  blockedByCards?: readonly string[];
  blockersComplete?: boolean;
  milestone?: string | null;
  /** The id of the card's milestone. */
  milestoneId?: string | null;
  project?: string | null;
  createdAt?: number;
  milestoneOrder?: number | null;
  kind?: "bug" | "feature" | null;
  labels?: readonly string[];
  blocks?: readonly TrackerBlocked[];
  blocksComplete?: boolean;
  /** The tracker project id the card sits in. */
  projectId?: string | null;
  /** The name of that project; it defaults to the id. */
  projectName?: string;
  /** The key of the card's team; the connection's team holds the tracker's states. */
  teamKey?: string;
  /** A state of another team, which the tracker's own states do not hold. */
  state?: TrackerState;
  /** The parent epic id. */
  parent?: string;
  url?: string;
};

const isOpenCard = (c: TrackerCard): boolean =>
  c.state.type !== "completed" && c.state.type !== "canceled" && c.state.name !== "Done";

/**
 * A team held in memory: the states, projects, milestones and cards, and every Tracker
 * call on them. The file tracker keeps it in a JSON file; the test tracker adds its
 * controls on top. A call here records nothing and fails only for a bad argument.
 */
export class MemoryTracker implements Tracker {
  readonly comments: { id: string; body: string }[] = [];
  protected states_: readonly TrackerState[];
  readonly cards = new Map<string, TrackerCard>();
  /** Per card, the blockers whose `done` follows their own card's state; see `put`. */
  protected readonly followed = new Map<string, readonly LinearId[]>();
  /** The links "blocker blocks blocked"; `blockedBy` reads them. */
  readonly links: { readonly blocker: string; readonly blocked: string }[] = [];
  readonly descriptions = new Map<string, string>();
  protected readonly projectIds = new Map<string, string | null>();
  protected readonly projectNames = new Map<string, string>();
  /** Per created card, its type. */
  readonly kinds = new Map<string, "bug" | "feature">();
  /** Per card, its priority; a card not in the map holds `none`. */
  readonly priorities = new Map<string, PriorityLevel>();
  protected readonly teamKeys = new Map<string, string>();
  /** Per card, when it was last updated; a card not in the map was never updated (time 0). */
  readonly updatedAt = new Map<string, number>();
  /** The time a write stamps on the card it changes. */
  clock: Clock = systemClock;

  /** Stamps the cards a write changed, as the tracker does. */
  protected touch(...ids: string[]): void {
    for (const id of ids) this.updatedAt.set(id, this.clock.now());
  }
  /** The workspace's projects, as `projects()` returns them. */
  projectList: TrackerProject[] = [];
  /** Per project id, the milestones `milestones()` returns, lowest `sortOrder` first. */
  readonly projectMilestones = new Map<string, TrackerMilestone[]>();
  /** The milestone names a card's milestone must be one of, when no project says. */
  milestoneNames: string[] = [];
  /** The number of the next card `createCard` makes. */
  nextNumber = 100;
  /** The number of the next milestone `createMilestone` makes. */
  nextMilestone = 1;
  /** The text before the number in the id of a created card. */
  idPrefix = "FAKE";
  /** True: `createCard` refuses a project or milestone the tracker does not hold. */
  protected strict = false;

  constructor(states: readonly TrackerState[]) {
    this.states_ = states;
  }

  /**
   * Adds or replaces a card in the state with the given name. `blockedBy` fixes each
   * blocker's `done` now. `blockedByCards` names blockers whose `done` is read each time
   * from their card: true while that card is in a completed state (type `completed`, or
   * named Done), false while it is anywhere else or missing.
   */
  put(
    id: string,
    stateName: string,
    title = `card ${id}`,
    description = "",
    extra: CardExtra = {},
  ): void {
    const state = extra.state ?? this.states_.find((s) => s.name === stateName);
    if (state === undefined) throw new Error(`fake: no state named ${stateName}`);
    this.projectIds.set(id, extra.projectId ?? null);
    if (extra.projectName !== undefined) this.projectNames.set(id, extra.projectName);
    this.teamKeys.set(id, extra.teamKey ?? "TEAM");
    this.followed.set(
      id,
      (extra.blockedByCards ?? []).map((b) => LinearId.parse(b)),
    );
    this.store(id, state, title, description, extra);
  }

  /**
   * The card as a read returns it: followed blockers take their card's current state, and the
   * cards it blocks through `addBlocks` come back as `blocks`, as Linear returns them.
   */
  protected view(read: TrackerCard): TrackerCard {
    const at = this.updatedAt.get(read.id) ?? 0;
    const card = at > 0 ? { ...read, updatedAt: at } : read;
    const followed = [
      ...(this.followed.get(card.id) ?? []),
      ...this.links.filter((l) => l.blocked === card.id).map((l) => LinearId.parse(l.blocker)),
    ];
    const blocked = this.links
      .filter((l) => l.blocker === card.id)
      .map((l) => this.blockedEntry(LinearId.parse(l.blocked)));
    if (followed.length === 0 && blocked.length === 0) return card;
    const live = followed.map((id) => {
      const state = this.cards.get(id)?.state;
      return {
        id,
        done: state !== undefined && (isClosedType(state.type) || state.name === "Done"),
        ...(state?.type === "canceled" ? { canceled: true } : {}),
      };
    });
    return {
      ...card,
      blockedBy: [...card.blockedBy, ...live],
      blocks: [...card.blocks, ...blocked.filter((b) => !card.blocks.some((x) => x.id === b.id))],
    };
  }

  /** One `blocks` entry: whether the blocked card is open and in a started state. */
  private blockedEntry(id: LinearId): TrackerBlocked {
    const state = this.cards.get(id)?.state;
    const closed = state === undefined || isClosedType(state.type) || state.name === "Done";
    const started =
      state !== undefined &&
      (state.type === undefined
        ? /^in (progress|review)$/i.test(state.name)
        : state.type === "started");
    return { id, open: !closed, started: !closed && started };
  }

  protected urlFor(id: string): string {
    return `https://example.test/${id}`;
  }

  protected store(
    id: string,
    state: TrackerState,
    title: string,
    description: string,
    extra: CardExtra = {},
  ): TrackerCard {
    const linearId = LinearId.parse(id);
    const card: TrackerCard = {
      id: linearId,
      title,
      state,
      url: extra.url ?? this.urlFor(id),
      rank: extra.rank ?? 0,
      priority: extra.priority ?? 0,
      blockedBy: extra.blockedBy ?? [],
      blockersComplete: extra.blockersComplete ?? true,
      milestone: extra.milestone ?? null,
      project: extra.project === undefined ? "P" : extra.project,
      createdAt: extra.createdAt ?? 0,
      milestoneOrder: extra.milestoneOrder ?? null,
      kind: extra.kind ?? null,
      ...(extra.labels === undefined ? {} : { labels: extra.labels }),
      ...idFields(extra),
      blocks: extra.blocks ?? [],
      blocksComplete: extra.blocksComplete ?? true,
      ...(extra.parent === undefined ? {} : { parent: LinearId.parse(extra.parent) }),
    };
    this.cards.set(id, card);
    this.descriptions.set(id, description);
    return card;
  }

  /** The milestone names a card may take; the file tracker reads its project's. */
  protected milestoneNamesOf(_card: TrackerCard): string[] {
    return this.milestoneNames;
  }

  projects(): Promise<Result<TrackerProject[], TrackerError>> {
    return Promise.resolve(ok([...this.projectList]));
  }

  milestones(projectId: string): Promise<Result<TrackerMilestone[], TrackerError>> {
    return Promise.resolve(
      ok(
        [...(this.projectMilestones.get(projectId) ?? [])].sort(
          (a, b) => a.sortOrder - b.sortOrder,
        ),
      ),
    );
  }

  openMilestones(projectId: string): Promise<Result<TrackerMilestone[], TrackerError>> {
    const seen = new Map<string, TrackerMilestone>();
    for (const c of this.cards.values()) {
      if (this.projectIds.get(c.id) !== projectId || !isOpenCard(c)) continue;
      if (c.milestone === null || c.milestoneOrder === null) continue;
      const key = `${c.milestone}\u0000${c.milestoneOrder}`;
      seen.set(key, { id: key, name: c.milestone, sortOrder: c.milestoneOrder });
    }
    return Promise.resolve(ok([...seen.values()].sort((a, b) => a.sortOrder - b.sortOrder)));
  }

  createMilestone(
    projectId: string,
    name: string,
    sortOrder: number,
  ): Promise<Result<TrackerMilestone, TrackerError>> {
    const made = { id: `new-milestone-${this.nextMilestone++}`, name, sortOrder };
    this.projectMilestones.set(projectId, [...(this.projectMilestones.get(projectId) ?? []), made]);
    return Promise.resolve(ok(made));
  }

  updateMilestone(
    milestoneId: string,
    change: { name?: string; sortOrder?: number },
  ): Promise<Result<TrackerMilestone, TrackerError>> {
    for (const list of this.projectMilestones.values()) {
      const at = list.findIndex((m) => m.id === milestoneId);
      const old = list[at];
      if (old === undefined) continue;
      const changed = { ...old, ...change };
      list[at] = changed;
      return Promise.resolve(ok(changed));
    }
    return Promise.resolve(err({ kind: "request-failed", detail: `no milestone ${milestoneId}` }));
  }

  states(team?: string): Promise<Result<TrackerState[], TrackerError>> {
    const all = [...this.states_];
    return Promise.resolve(ok(team === undefined ? all : all.filter((s) => s.team === team)));
  }

  card(id: LinearId): Promise<Result<TrackerCardDetail, TrackerError>> {
    const card = this.cards.get(id);
    if (card === undefined) return Promise.resolve(err({ kind: "not-found", id }));
    return Promise.resolve(
      ok({
        ...this.view(card),
        description: this.descriptions.get(id) ?? "",
        comments: this.comments.filter((c) => c.id === id).map((c) => c.body),
        commentIds: this.comments.flatMap((c, i) => (c.id === id ? [`${id}#${i + 1}`] : [])),
        updatedAt: this.updatedAt.get(id) ?? 0,
      }),
    );
  }

  cardsOfProject(projectId: string): Promise<Result<TrackerCard[], TrackerError>> {
    return Promise.resolve(
      ok(
        [...this.cards.values()]
          .filter((c) => this.projectIds.get(c.id) === projectId)
          .map((c) => this.view(c)),
      ),
    );
  }

  cardsInStates(
    stateIds: readonly string[],
    updatedSince?: number,
  ): Promise<Result<TrackerCard[], TrackerError>> {
    return Promise.resolve(
      ok(
        [...this.cards.values()]
          .filter(
            (c) => (this.teamKeys.get(c.id) ?? "TEAM") === "TEAM" && stateIds.includes(c.state.id),
          )
          .filter(
            (c) => updatedSince === undefined || (this.updatedAt.get(c.id) ?? 0) > updatedSince,
          )
          .map((c) => this.view(c)),
      ),
    );
  }

  openCardTimes(
    stateIds: readonly string[],
    pageSize = 250,
  ): Promise<Result<CardTimes, TrackerError>> {
    const cards = [...this.cards.values()]
      .filter(
        (c) => (this.teamKeys.get(c.id) ?? "TEAM") === "TEAM" && stateIds.includes(c.state.id),
      )
      .map((c) => ({ id: c.id, updatedAt: this.updatedAt.get(c.id) ?? 0 }));
    return Promise.resolve(
      ok({ cards, pages: Math.max(1, Math.ceil(cards.length / Math.max(1, pageSize))) }),
    );
  }

  doneAmong(
    ids: readonly LinearId[],
    doneStateId: string,
  ): Promise<Result<LinearId[], TrackerError>> {
    return Promise.resolve(ok(ids.filter((id) => this.cards.get(id)?.state.id === doneStateId)));
  }

  cardProject(id: LinearId): Promise<Result<CardProject | null, TrackerError>> {
    if (!this.cards.has(id)) return Promise.resolve(err({ kind: "not-found", id }));
    const pid = this.projectIds.get(id) ?? null;
    return Promise.resolve(
      ok(pid === null ? null : { id: pid, name: this.projectNames.get(id) ?? pid }),
    );
  }

  /** Documents by id, for tests. */
  readonly documents = new Map<string, TrackerDocument>();

  document(id: string): Promise<Result<TrackerDocument, TrackerError>> {
    const doc = this.documents.get(id);
    return Promise.resolve(
      doc === undefined ? err({ kind: "request-failed", detail: `no document ${id}` }) : ok(doc),
    );
  }

  hasSubIssues(id: LinearId): Promise<Result<boolean, TrackerError>> {
    if (!this.cards.has(id)) return Promise.resolve(err({ kind: "not-found", id }));
    return Promise.resolve(ok([...this.cards.values()].some((c) => c.parent === id)));
  }

  blockedBy(id: LinearId): Promise<Result<BaseCard[], TrackerError>> {
    if (!this.cards.has(id)) return Promise.resolve(err({ kind: "not-found", id }));
    const ids = [
      ...(this.followed.get(id) ?? []),
      ...this.links.filter((l) => l.blocked === id).map((l) => LinearId.parse(l.blocker)),
    ];
    return Promise.resolve(
      ok(ids.map((b) => ({ id: b, state: this.cards.get(b)?.state.name ?? "Unknown" }))),
    );
  }

  setPriority(id: LinearId, level: PriorityLevel): Promise<Result<void, TrackerError>> {
    if (!this.cards.has(id)) return Promise.resolve(err({ kind: "not-found", id }));
    this.priorities.set(id, level);
    this.touch(id);
    return Promise.resolve(ok(undefined));
  }

  addBlocks(id: LinearId, other: LinearId): Promise<Result<"written" | "unchanged", TrackerError>> {
    if (!this.cards.has(id)) return Promise.resolve(err({ kind: "not-found", id }));
    if (!this.cards.has(other)) return Promise.resolve(err({ kind: "not-found", id: other }));
    if (this.links.some((l) => l.blocker === id && l.blocked === other)) {
      return Promise.resolve(ok("unchanged"));
    }
    this.links.push({ blocker: id, blocked: other });
    this.touch(id, other);
    return Promise.resolve(ok("written"));
  }

  removeBlocks(
    id: LinearId,
    other: LinearId,
  ): Promise<Result<"written" | "unchanged", TrackerError>> {
    const at = this.links.findIndex((l) => l.blocker === id && l.blocked === other);
    if (at < 0) return Promise.resolve(ok("unchanged"));
    this.links.splice(at, 1);
    this.touch(id, other);
    return Promise.resolve(ok("written"));
  }

  comment(id: LinearId, body: string): Promise<Result<string, TrackerError>> {
    if (!this.cards.has(id)) return Promise.resolve(err({ kind: "not-found", id }));
    this.comments.push({ id, body });
    this.touch(id);
    return Promise.resolve(ok(`${id}#${this.comments.length}`));
  }

  setState(id: LinearId, stateId: string): Promise<Result<TrackerCard, TrackerError>> {
    return this.moveToState(id, stateId);
  }

  /** The move that `setState` makes; a subclass that wraps `setState` calls it. */
  protected moveToState(id: LinearId, stateId: string): Promise<Result<TrackerCard, TrackerError>> {
    const card = this.cards.get(id);
    const state = this.states_.find((s) => s.id === stateId);
    if (card === undefined) return Promise.resolve(err({ kind: "not-found", id }));
    if (state === undefined) {
      return Promise.resolve(err({ kind: "request-failed", detail: "no such state" }));
    }
    const moved = { ...card, state };
    this.cards.set(id, moved);
    this.touch(id);
    return Promise.resolve(ok(this.view(moved)));
  }

  setMilestone(
    id: LinearId,
    name: string | null,
    fallbackProject?: string,
  ): Promise<Result<TrackerCard, TrackerError>> {
    const card = this.cards.get(id);
    if (card === undefined) return Promise.resolve(err({ kind: "not-found", id }));
    if (name !== null) {
      const names = this.milestoneNamesOf(card);
      const n = names.filter((m) => m === name).length;
      if (n !== 1) {
        return Promise.resolve(
          err({
            kind: "bad-response",
            detail: `${n === 0 ? "no milestone named" : "ambiguous"} "${name}"; available: ${names.join(", ")}`,
          }),
        );
      }
    }
    if (card.project === null && fallbackProject === undefined) {
      return Promise.resolve(
        err({ kind: "request-failed", detail: `${id} has no project, so no milestone` }),
      );
    }
    const updated = {
      ...card,
      milestone: name,
      project: card.project ?? fallbackProject ?? null,
    };
    this.cards.set(id, updated);
    this.touch(id);
    return Promise.resolve(ok(this.view(updated)));
  }

  updateCard(
    id: LinearId,
    input: { title?: string; description: string },
  ): Promise<Result<TrackerCard & { readonly description: string }, TrackerError>> {
    const card = this.cards.get(id);
    if (card === undefined) return Promise.resolve(err({ kind: "not-found", id }));
    const updated = { ...card, title: input.title ?? card.title };
    this.cards.set(id, updated);
    this.descriptions.set(id, this.rewrite(input.description));
    this.touch(id);
    return Promise.resolve(ok({ ...this.view(updated), description: input.description }));
  }

  /** Plays a tracker that rewrites stored text (for example, links a bare name). */
  rewrite: (text: string) => string = (text) => text;

  /** The project id and name `createCard` files a card under, for the project name given. */
  protected projectForCreate(name: string): { id: string | null; name: string } | TrackerError {
    if (!this.strict) return { id: null, name };
    const found = this.projectList.find((p) => p.name === name || p.id === name);
    if (found === undefined) {
      const known = this.projectList.map((p) => p.name).join(", ") || "none";
      return { kind: "request-failed", detail: `no project named "${name}"; known: ${known}` };
    }
    return { id: found.id, name: found.name };
  }

  createCard(input: {
    title: string;
    description: string;
    project: string;
    milestone?: string | null;
    kind?: "bug" | "feature";
    priority?: PriorityLevel;
    state?: "todo";
  }): Promise<Result<TrackerCard, TrackerError>> {
    const type = createStateType(input.state);
    const backlog = this.states_.find((s) => s.type === type);
    if (backlog === undefined) {
      return Promise.resolve(err({ kind: "request-failed", detail: `fake: no ${type} state` }));
    }
    const project = this.projectForCreate(input.project);
    if ("kind" in project) return Promise.resolve(err(project));
    let milestoneOrder: number | null = null;
    if (this.strict && input.milestone !== undefined && input.milestone !== null) {
      const held = this.projectMilestones
        .get(project.id ?? "")
        ?.filter((m) => m.name === input.milestone);
      if (held?.length !== 1) {
        return Promise.resolve(
          err({
            kind: "bad-response",
            detail: `${held?.length ? "ambiguous" : "no milestone named"} "${input.milestone}"`,
          }),
        );
      }
      milestoneOrder = held[0]?.sortOrder ?? null;
    }
    const id = `${this.idPrefix}-${this.nextNumber++}`;
    if (project.id !== null) {
      this.projectIds.set(id, project.id);
      this.projectNames.set(id, project.name);
    }
    const stored = this.store(id, backlog, input.title, input.description, {
      project: project.name,
      projectId: project.id,
      milestone: input.milestone ?? null,
      milestoneOrder,
      ...(input.priority === undefined
        ? {}
        : { priority: PRIORITY_LEVELS.indexOf(input.priority) }),
    });
    if (input.kind !== undefined) this.kinds.set(id, input.kind);
    this.touch(id);
    return Promise.resolve(ok(this.view(stored)));
  }
}
