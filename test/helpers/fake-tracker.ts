import type { Connection } from "../../src/core/config.ts";
import type { LinearId } from "../../src/core/ids.ts";
import { err, type Result } from "../../src/core/result.ts";
import { MemoryTracker } from "../../src/trackers/memory.ts";
import type {
  BaseCard,
  CardProject,
  PriorityLevel,
  TrackerCard,
  TrackerCardDetail,
  TrackerError,
  TrackerFactory,
  TrackerMilestone,
  TrackerProject,
  TrackerState,
} from "../../src/trackers/tracker.ts";
import { asCredential } from "../../src/trackers/tracker.ts";

export type FakeCall =
  | { readonly op: "states" }
  | { readonly op: "projects" }
  | { readonly op: "milestones"; readonly projectId: string }
  | { readonly op: "openMilestones"; readonly projectId: string }
  | {
      readonly op: "createMilestone";
      readonly projectId: string;
      readonly name: string;
      readonly sortOrder: number;
    }
  | {
      readonly op: "updateMilestone";
      readonly milestoneId: string;
      readonly change: { readonly name?: string; readonly sortOrder?: number };
    }
  | { readonly op: "card"; readonly id: string }
  | { readonly op: "cardsOfProject"; readonly projectId: string }
  | {
      readonly op: "cardsInStates";
      readonly stateIds: readonly string[];
      readonly updatedSince?: number;
    }
  | { readonly op: "doneAmong"; readonly ids: readonly string[]; readonly doneStateId: string }
  | { readonly op: "cardProject"; readonly id: string }
  | { readonly op: "blockedBy"; readonly id: string }
  | { readonly op: "hasSubIssues"; readonly id: string }
  | { readonly op: "setPriority"; readonly id: string; readonly level: PriorityLevel }
  | { readonly op: "addBlocks"; readonly id: string; readonly other: string }
  | { readonly op: "removeBlocks"; readonly id: string; readonly other: string }
  | { readonly op: "comment"; readonly id: string; readonly body: string }
  | { readonly op: "setState"; readonly id: string; readonly stateId: string }
  | {
      readonly op: "setMilestone";
      readonly id: string;
      readonly name: string | null;
      readonly fallbackProject?: string;
    }
  | {
      readonly op: "updateCard";
      readonly id: string;
      readonly title?: string;
      readonly description: string;
    }
  | {
      readonly op: "createCard";
      readonly title: string;
      readonly description: string;
      readonly project: string;
      readonly milestone?: string | null;
      readonly kind?: "bug" | "feature";
      readonly priority?: PriorityLevel;
      readonly team?: string;
      readonly parent?: string;
      readonly state?: "todo";
    };

/**
 * An in-memory team for tests, over the shared `MemoryTracker`. Tests change `cards`
 * directly to play the part of someone editing the card in Linear. Every call is
 * recorded in `calls`; a test can plant errors, hold calls at a gate and wait for calls.
 */
export class FakeTracker extends MemoryTracker {
  readonly calls: FakeCall[] = [];
  /** When set, every call fails with this error. */
  failWith: TrackerError | null = null;
  /** Calls that fail with `failOnlyWith`, while the others work. */
  readonly failOps = new Set<FakeCall["op"]>();
  failOnlyWith: TrackerError = { kind: "request-failed", detail: "the fake tracker is down" };

  /** When set, `createCard` records its call, then waits for this before it stores the card. */
  createGate: Promise<void> | null = null;
  /** When set, `card` records its call, then waits for this before it answers. */
  cardGate: Promise<void> | null = null;
  /** When set, `comment` records its call, then waits for this before it stores the comment. */
  commentGate: Promise<void> | null = null;
  readonly #waiters: { op: FakeCall["op"]; count: number; resolve: () => void }[] = [];

  /** Records the call; the planted error, when there is one, is its answer. */
  #record(call: FakeCall): TrackerError | null {
    this.calls.push(call);
    this.#wake();
    if (this.failOps.has(call.op)) return this.failOnlyWith;
    return this.failWith;
  }

  /** Records the call, then runs `run` unless an error is planted. */
  #run<T>(
    call: FakeCall,
    run: () => Promise<Result<T, TrackerError>>,
  ): Promise<Result<T, TrackerError>> {
    const failure = this.#record(call);
    return failure === null ? run() : Promise.resolve(err(failure));
  }

  #wake(): void {
    for (const w of [...this.#waiters]) {
      if (this.calls.filter((c) => c.op === w.op).length >= w.count) {
        this.#waiters.splice(this.#waiters.indexOf(w), 1);
        w.resolve();
      }
    }
  }

  /** Resolves once `calls` holds at least `count` entries of `op`. */
  waitForCalls(op: FakeCall["op"], count: number): Promise<void> {
    if (this.calls.filter((c) => c.op === op).length >= count) return Promise.resolve();
    return new Promise((resolve) => {
      this.#waiters.push({ op, count, resolve });
    });
  }

  override projects(): Promise<Result<TrackerProject[], TrackerError>> {
    return this.#run({ op: "projects" }, () => super.projects());
  }

  override milestones(projectId: string): Promise<Result<TrackerMilestone[], TrackerError>> {
    return this.#run({ op: "milestones", projectId }, () => super.milestones(projectId));
  }

  override openMilestones(projectId: string): Promise<Result<TrackerMilestone[], TrackerError>> {
    return this.#run({ op: "openMilestones", projectId }, () => super.openMilestones(projectId));
  }

  override createMilestone(
    projectId: string,
    name: string,
    sortOrder: number,
  ): Promise<Result<TrackerMilestone, TrackerError>> {
    return this.#run({ op: "createMilestone", projectId, name, sortOrder }, () =>
      super.createMilestone(projectId, name, sortOrder),
    );
  }

  override updateMilestone(
    milestoneId: string,
    change: { name?: string; sortOrder?: number },
  ): Promise<Result<TrackerMilestone, TrackerError>> {
    return this.#run({ op: "updateMilestone", milestoneId, change: { ...change } }, () =>
      super.updateMilestone(milestoneId, change),
    );
  }

  override states(): Promise<Result<TrackerState[], TrackerError>> {
    return this.#run({ op: "states" }, () => super.states());
  }

  override async card(id: LinearId): Promise<Result<TrackerCardDetail, TrackerError>> {
    const answer = this.#run({ op: "card", id }, () => super.card(id));
    if (this.cardGate !== null) await this.cardGate;
    return answer;
  }

  override cardsOfProject(projectId: string): Promise<Result<TrackerCard[], TrackerError>> {
    return this.#run({ op: "cardsOfProject", projectId }, () => super.cardsOfProject(projectId));
  }

  override cardsInStates(
    stateIds: readonly string[],
    updatedSince?: number,
  ): Promise<Result<TrackerCard[], TrackerError>> {
    const call: FakeCall =
      updatedSince === undefined
        ? { op: "cardsInStates", stateIds: [...stateIds] }
        : { op: "cardsInStates", stateIds: [...stateIds], updatedSince };
    return this.#run(call, () => super.cardsInStates(stateIds, updatedSince));
  }

  /** One recorded call per 250 ids, as the Linear adapter sends one request per 250 numbers. */
  override async doneAmong(
    ids: readonly LinearId[],
    doneStateId: string,
  ): Promise<Result<LinearId[], TrackerError>> {
    const done: LinearId[] = [];
    for (let at = 0; at < ids.length; at += 250) {
      const chunk = ids.slice(at, at + 250);
      const res = await this.#run({ op: "doneAmong", ids: [...chunk], doneStateId }, () =>
        super.doneAmong(chunk, doneStateId),
      );
      if (!res.ok) return res;
      done.push(...res.value);
    }
    return { ok: true, value: done };
  }

  override cardProject(id: LinearId): Promise<Result<CardProject | null, TrackerError>> {
    return this.#run({ op: "cardProject", id }, () => super.cardProject(id));
  }

  override hasSubIssues(id: LinearId): Promise<Result<boolean, TrackerError>> {
    return this.#run({ op: "hasSubIssues", id }, () => super.hasSubIssues(id));
  }

  override blockedBy(id: LinearId): Promise<Result<BaseCard[], TrackerError>> {
    return this.#run({ op: "blockedBy", id }, () => super.blockedBy(id));
  }

  override setPriority(id: LinearId, level: PriorityLevel): Promise<Result<void, TrackerError>> {
    return this.#run({ op: "setPriority", id, level }, () => super.setPriority(id, level));
  }

  override addBlocks(
    id: LinearId,
    other: LinearId,
  ): Promise<Result<"written" | "unchanged", TrackerError>> {
    return this.#run({ op: "addBlocks", id, other }, () => super.addBlocks(id, other));
  }

  override removeBlocks(
    id: LinearId,
    other: LinearId,
  ): Promise<Result<"written" | "unchanged", TrackerError>> {
    return this.#run({ op: "removeBlocks", id, other }, () => super.removeBlocks(id, other));
  }

  override async comment(id: LinearId, body: string): Promise<Result<string, TrackerError>> {
    const failure = this.#record({ op: "comment", id, body });
    if (this.commentGate !== null) await this.commentGate;
    if (failure !== null) return err(failure);
    return super.comment(id, body);
  }

  override setState(id: LinearId, stateId: string): Promise<Result<TrackerCard, TrackerError>> {
    return this.#run({ op: "setState", id, stateId }, () => super.setState(id, stateId));
  }

  override setMilestone(
    id: LinearId,
    name: string | null,
    fallbackProject?: string,
  ): Promise<Result<TrackerCard, TrackerError>> {
    const call: FakeCall =
      fallbackProject === undefined
        ? { op: "setMilestone", id, name }
        : { op: "setMilestone", id, name, fallbackProject };
    return this.#run(call, () => super.setMilestone(id, name, fallbackProject));
  }

  override updateCard(
    id: LinearId,
    input: { title?: string; description: string },
  ): Promise<Result<TrackerCard & { readonly description: string }, TrackerError>> {
    return this.#run({ op: "updateCard", id, ...input }, () => super.updateCard(id, input));
  }

  override async createCard(input: {
    title: string;
    description: string;
    project: string;
    milestone?: string | null;
    kind?: "bug" | "feature";
    priority?: PriorityLevel;
    team?: string;
    parent?: string;
    state?: "todo";
  }): Promise<Result<TrackerCard, TrackerError>> {
    const failure = this.#record({ op: "createCard", ...input });
    if (this.createGate !== null) await this.createGate;
    if (failure !== null) return err(failure);
    return super.createCard(input);
  }
}

/** A factory that hands out one fake per connection name and records each key it got. */
export function fakeFactory(fakes: Readonly<Record<string, FakeTracker>>): {
  factory: TrackerFactory;
  built: { name: string; connection: Connection; apiKey: string }[];
} {
  const built: { name: string; connection: Connection; apiKey: string }[] = [];
  const factory: TrackerFactory = (name, connection, credential) => {
    built.push({ name, connection, apiKey: asCredential(credential).apiKey });
    const fake = fakes[name];
    if (fake === undefined) throw new Error(`fake: no tracker for connection ${name}`);
    return fake;
  };
  return { factory, built };
}
