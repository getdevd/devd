import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import { systemClock } from "../core/clock.ts";
import type { LinearId } from "../core/ids.ts";
import { err, ok, type Result } from "../core/result.ts";
import { MemoryTracker } from "./memory.ts";
import {
  PRIORITY_LEVELS,
  type PriorityLevel,
  type Tracker,
  type TrackerCard,
  type TrackerError,
  type TrackerFactory,
  type TrackerState,
} from "./tracker.ts";

/**
 * The JSON file of a `file` connection: the team's states, the workspace's projects, the
 * milestones of each project and the cards. A card names its state by the state's name and
 * its project by the project's id or name. Every call reads the file first, and every call
 * that changes something writes it again, so the next command reads the new state.
 */
const StateEntry = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  type: z.string().min(1).optional(),
});
const ProjectEntry = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  url: z.string().optional(),
});
const MilestoneEntry = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  sortOrder: z.number(),
});
const CardEntry = z.strictObject({
  id: z.string().min(1),
  title: z.string(),
  state: z.string().min(1),
  description: z.string().optional(),
  project: z.string().min(1).nullable().optional(),
  milestone: z.string().min(1).nullable().optional(),
  /** Linear's number, 0 (none) to 4. */
  priority: z.number().int().min(0).max(4).optional(),
  rank: z.number().optional(),
  created_at: z.number().optional(),
  kind: z.enum(["bug", "feature"]).nullable().optional(),
  blocked_by: z.array(z.string().min(1)).optional(),
  /** The card's parent epic, so a scratch run can hold steps. */
  parent: z.string().min(1).optional(),
  comments: z.array(z.string()).optional(),
  /** When a write last changed the card (epoch ms); a card written by hand may omit it. */
  updated_at: z.number().optional(),
});
const TrackerFile = z.strictObject({
  id_prefix: z.string().min(1).optional(),
  next_number: z.number().int().min(1).optional(),
  states: z.array(StateEntry).min(1),
  projects: z.array(ProjectEntry).default([]),
  milestones: z.record(z.string(), z.array(MilestoneEntry)).default({}),
  cards: z.array(CardEntry).default([]),
});
type TrackerFile = z.infer<typeof TrackerFile>;

function failure(detail: string): Result<never, TrackerError> {
  return err({ kind: "request-failed", detail });
}

export class FileTracker extends MemoryTracker {
  readonly #path: string;
  readonly #clock: Clock;
  #tail: Promise<void> = Promise.resolve();

  constructor(path: string, clock: Clock) {
    super([]);
    this.#path = path;
    this.#clock = clock;
    this.clock = clock;
    this.strict = true;
  }

  /**
   * One call at a time: each reads the file, runs, and writes the file when it changed
   * something.
   */
  #sync<T>(
    write: boolean,
    run: () => Promise<Result<T, TrackerError>>,
  ): Promise<Result<T, TrackerError>> {
    const next = this.#tail.then(async () => {
      const read = this.#load();
      if (read !== null) return failure(read);
      const before = write ? this.#entries() : null;
      const answer = await run();
      if (!write || !answer.ok) return answer;
      this.#stamp(before);
      const saved = this.#save();
      return saved === null ? answer : failure(saved);
    });
    this.#tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  protected override urlFor(id: string): string {
    return `file://${this.#path}#${id}`;
  }

  protected override milestoneNamesOf(card: TrackerCard): string[] {
    return (this.projectMilestones.get(card.projectId ?? "") ?? []).map((m) => m.name);
  }

  /** Reads the file into memory. Returns the failure text, or null. */
  #load(): string | null {
    let file: TrackerFile;
    try {
      file = TrackerFile.parse(JSON.parse(readFileSync(this.#path, "utf8")));
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      return `cannot read the tracker file ${this.#path}: ${why}`;
    }
    this.#clear();
    this.states_ = file.states.map(
      (s): TrackerState => ({
        id: s.id,
        name: s.name,
        ...(s.type === undefined ? {} : { type: s.type }),
      }),
    );
    this.projectList = file.projects.map((p) => ({
      id: p.id,
      name: p.name,
      url: p.url ?? `file://${this.#path}#${p.id}`,
    }));
    for (const [projectId, list] of Object.entries(file.milestones)) {
      this.projectMilestones.set(
        projectId,
        list.map((m) => ({ ...m })),
      );
    }
    this.idPrefix = file.id_prefix ?? "T";
    let highest = 0;
    for (const entry of file.cards) {
      const bad = this.#loadCard(entry);
      if (bad !== null) return bad;
      this.updatedAt.set(entry.id, entry.updated_at ?? 0);
      const number = Number(entry.id.slice(entry.id.lastIndexOf("-") + 1));
      if (Number.isInteger(number)) highest = Math.max(highest, number);
    }
    this.nextNumber = file.next_number ?? highest + 1;
    this.nextMilestone = [...this.projectMilestones.values()].flat().length + 1;
    while (this.#milestoneIdTaken(`new-milestone-${this.nextMilestone}`)) this.nextMilestone++;
    return null;
  }

  #clear(): void {
    this.cards.clear();
    this.descriptions.clear();
    this.projectIds.clear();
    this.projectNames.clear();
    this.teamKeys.clear();
    this.followed.clear();
    this.kinds.clear();
    this.priorities.clear();
    this.projectMilestones.clear();
    this.links.length = 0;
    this.comments.length = 0;
  }

  #loadCard(entry: TrackerFile["cards"][number]): string | null {
    const state = this.states_.find((s) => s.name === entry.state);
    if (state === undefined) return `card ${entry.id} is in the unknown state "${entry.state}"`;
    const wanted = entry.project ?? null;
    const project = this.projectList.find((p) => p.id === wanted || p.name === wanted);
    const milestone = entry.milestone ?? null;
    const found = this.#milestoneOf(project?.id, milestone);
    this.projectIds.set(entry.id, project?.id ?? null);
    if (project !== undefined) this.projectNames.set(entry.id, project.name);
    this.teamKeys.set(entry.id, "TEAM");
    this.followed.set(entry.id, []);
    this.store(entry.id, state, entry.title, entry.description ?? "", {
      rank: entry.rank ?? 0,
      priority: entry.priority ?? 0,
      milestone,
      milestoneOrder: found.order,
      milestoneId: found.id,
      project: project?.name ?? null,
      projectId: project?.id ?? null,
      createdAt: entry.created_at ?? 0,
      kind: entry.kind ?? null,
      ...(entry.parent === undefined ? {} : { parent: entry.parent }),
    });
    this.#loadNotes(entry);
    return null;
  }

  #loadNotes(entry: TrackerFile["cards"][number]): void {
    for (const blocker of entry.blocked_by ?? []) {
      this.links.push({ blocker, blocked: entry.id });
    }
    for (const body of entry.comments ?? []) this.comments.push({ id: entry.id, body });
  }

  /** The id and the order of the milestone `name` of a project; null for each when there is none. */
  #milestoneOf(
    projectId: string | undefined,
    name: string | null,
  ): { id: string | null; order: number | null } {
    const list = projectId === undefined ? [] : (this.projectMilestones.get(projectId) ?? []);
    const found = list.find((m) => m.name === name);
    return { id: found?.id ?? null, order: found?.sortOrder ?? null };
  }

  #milestoneIdTaken(id: string): boolean {
    return [...this.projectMilestones.values()].some((l) => l.some((m) => m.id === id));
  }

  /** The file entry of a card, without its update time. */
  #entryOf(c: TrackerCard): Omit<TrackerFile["cards"][number], "updated_at"> {
    const level = this.priorities.get(c.id);
    const kind = this.kinds.get(c.id) ?? c.kind;
    const blockers = this.links.filter((l) => l.blocked === c.id).map((l) => l.blocker);
    const comments = this.comments.filter((m) => m.id === c.id).map((m) => m.body);
    return {
      id: c.id,
      title: c.title,
      state: c.state.name,
      description: this.descriptions.get(c.id) ?? "",
      project: this.projectIds.get(c.id) ?? c.project,
      milestone: c.milestone,
      priority: level === undefined ? c.priority : PRIORITY_LEVELS.indexOf(level),
      rank: c.rank,
      created_at: c.createdAt,
      kind,
      ...(blockers.length === 0 ? {} : { blocked_by: blockers }),
      ...(c.parent === undefined ? {} : { parent: c.parent }),
      ...(comments.length === 0 ? {} : { comments }),
    };
  }

  /** Each card's entry as text, to find the cards a write changed. */
  #entries(): Map<string, string> {
    return new Map([...this.cards.values()].map((c) => [c.id, JSON.stringify(this.#entryOf(c))]));
  }

  /** Sets the update time of each card whose entry differs from `before`, or is new. */
  #stamp(before: Map<string, string> | null): void {
    if (before === null) return;
    const now = this.#clock.now();
    for (const [id, text] of this.#entries())
      if (before.get(id) !== text) this.updatedAt.set(id, now);
  }

  /** Writes memory to the file, through a temporary file and a rename. */
  #save(): string | null {
    const projects = this.projectList;
    const file: TrackerFile = {
      id_prefix: this.idPrefix,
      next_number: this.nextNumber,
      states: this.states_.map((s) => ({
        id: s.id,
        name: s.name,
        ...(s.type === undefined ? {} : { type: s.type }),
      })),
      projects: projects.map((p) => ({ id: p.id, name: p.name, url: p.url })),
      milestones: Object.fromEntries(
        [...this.projectMilestones].map(([id, list]) => [id, list.map((m) => ({ ...m }))]),
      ),
      cards: [...this.cards.values()].map((c) => {
        const at = this.updatedAt.get(c.id) ?? 0;
        return { ...this.#entryOf(c), ...(at === 0 ? {} : { updated_at: at }) };
      }),
    };
    const temporary = `${this.#path}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`);
      renameSync(temporary, this.#path);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      return `cannot write the tracker file ${this.#path}: ${why}`;
    }
    return null;
  }

  override states(team?: string): ReturnType<Tracker["states"]> {
    return this.#sync(false, () => super.states(team));
  }

  override card(id: LinearId): ReturnType<Tracker["card"]> {
    return this.#sync(false, () => super.card(id));
  }

  override projects(): ReturnType<Tracker["projects"]> {
    return this.#sync(false, () => super.projects());
  }

  override milestones(projectId: string): ReturnType<Tracker["milestones"]> {
    return this.#sync(false, () => super.milestones(projectId));
  }

  override openMilestones(projectId: string): ReturnType<Tracker["openMilestones"]> {
    return this.#sync(false, () => super.openMilestones(projectId));
  }

  override cardsInStates(
    stateIds: readonly string[],
    updatedSince?: number,
  ): ReturnType<Tracker["cardsInStates"]> {
    return this.#sync(false, () => super.cardsInStates(stateIds, updatedSince));
  }

  override openCardTimes(
    stateIds: readonly string[],
    pageSize?: number,
  ): ReturnType<MemoryTracker["openCardTimes"]> {
    return this.#sync(false, () => super.openCardTimes(stateIds, pageSize));
  }

  override doneAmong(
    ids: readonly LinearId[],
    doneStateId: string,
  ): Promise<Result<LinearId[], TrackerError>> {
    return this.#sync(false, () => super.doneAmong(ids, doneStateId));
  }

  override cardsOfProject(projectId: string): ReturnType<Tracker["cardsOfProject"]> {
    return this.#sync(false, () => super.cardsOfProject(projectId));
  }

  override cardProject(id: LinearId): ReturnType<Tracker["cardProject"]> {
    return this.#sync(false, () => super.cardProject(id));
  }

  override blockedBy(id: LinearId): ReturnType<Tracker["blockedBy"]> {
    return this.#sync(false, () => super.blockedBy(id));
  }

  override createMilestone(
    projectId: string,
    name: string,
    sortOrder: number,
  ): ReturnType<Tracker["createMilestone"]> {
    return this.#sync(true, () => super.createMilestone(projectId, name, sortOrder));
  }

  override addBlocks(id: LinearId, other: LinearId): ReturnType<Tracker["addBlocks"]> {
    return this.#sync(true, () => super.addBlocks(id, other));
  }

  override removeBlocks(id: LinearId, other: LinearId): ReturnType<Tracker["removeBlocks"]> {
    return this.#sync(true, () => super.removeBlocks(id, other));
  }

  override comment(id: LinearId, body: string): ReturnType<Tracker["comment"]> {
    return this.#sync(true, () => super.comment(id, body));
  }

  override setState(id: LinearId, stateId: string): ReturnType<Tracker["setState"]> {
    return this.#sync(true, () => this.moveToState(id, stateId));
  }

  override updateCard(
    id: LinearId,
    input: { title?: string; description: string },
  ): ReturnType<Tracker["updateCard"]> {
    return this.#sync(true, () => super.updateCard(id, input));
  }

  override setPriority(id: LinearId, level: PriorityLevel): ReturnType<Tracker["setPriority"]> {
    return this.#sync(true, async () => {
      const card = this.cards.get(id);
      if (card !== undefined) {
        this.cards.set(id, { ...card, priority: PRIORITY_LEVELS.indexOf(level) });
      }
      return super.setPriority(id, level);
    });
  }

  override updateMilestone(
    milestoneId: string,
    change: { name?: string; sortOrder?: number },
  ): ReturnType<Tracker["updateMilestone"]> {
    return this.#sync(true, async () => {
      const before = [...this.projectMilestones.entries()]
        .flatMap(([projectId, list]) => list.map((m) => ({ projectId, m })))
        .find((x) => x.m.id === milestoneId);
      const res = await super.updateMilestone(milestoneId, change);
      if (!res.ok || before === undefined) return res;
      for (const [id, card] of this.cards) {
        if (card.projectId !== before.projectId || card.milestone !== before.m.name) continue;
        this.cards.set(id, {
          ...card,
          milestone: res.value.name,
          milestoneOrder: res.value.sortOrder,
        });
      }
      return res;
    });
  }

  override setMilestone(
    id: LinearId,
    name: string | null,
    fallbackProject?: string,
  ): ReturnType<Tracker["setMilestone"]> {
    return this.#sync(true, async () => {
      const res = await super.setMilestone(id, name, fallbackProject);
      if (!res.ok) return res;
      const order =
        name === null
          ? null
          : (this.projectMilestones.get(res.value.projectId ?? "")?.find((m) => m.name === name)
              ?.sortOrder ?? null);
      const stored = { ...res.value, milestoneOrder: order };
      this.cards.set(id, stored);
      return ok(stored);
    });
  }

  override createCard(
    input: Parameters<Tracker["createCard"]>[0],
  ): ReturnType<Tracker["createCard"]> {
    return this.#sync(true, async () => {
      const res = await super.createCard(input);
      if (!res.ok) return res;
      const stored = { ...res.value, createdAt: this.#clock.now() };
      this.cards.set(stored.id, stored);
      return ok(stored);
    });
  }
}

/** The id prefix of a tracker file: what a card made in it is named by. */
export function filePrefix(path: string): string {
  try {
    const prefix: unknown = JSON.parse(readFileSync(path, "utf8")).id_prefix;
    return typeof prefix === "string" && prefix !== "" ? prefix : "T";
  } catch {
    return "T";
  }
}

/**
 * A factory that opens a `file` connection on its JSON file and hands every other kind to
 * `other`. A file connection needs no key and sends no request.
 */
export function trackerByKind(other: TrackerFactory, clock: Clock = systemClock): TrackerFactory {
  return (name, connection, credential, origin) =>
    connection.kind === "file"
      ? new FileTracker(connection.file, clock)
      : other(name, connection, credential, origin);
}
