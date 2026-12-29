import { LinearClient } from "@linear/sdk";
import { z } from "zod";
import { currentCallContext } from "../core/call-context.ts";
import { currentCallScope, inCallScope } from "../core/call-scope.ts";
import { type Clock, systemClock } from "../core/clock.ts";
import type { Connection, LinearConnection } from "../core/config.ts";
import { settleWithin } from "../core/deadline.ts";
import { LinearId } from "../core/ids.ts";
import type { Logger } from "../core/log.ts";
import { err, ok, type Result } from "../core/result.ts";
import { graphqlUrlOverride } from "./app-token.ts";
import { escapeForTracker, unescapeFromTracker } from "./markdown-escape.ts";
import { currentListMarks, inListMarks, timedRequest } from "./request-timing.ts";
import {
  asCredential,
  type BaseCard,
  type CardProject,
  type CardTimes,
  CLOSED_TYPES,
  createStateType,
  isClosedType,
  PRIORITY_LEVELS,
  type PriorityLevel,
  type Tracker,
  type TrackerBlocked,
  type TrackerCard,
  type TrackerCardDetail,
  type TrackerDocument,
  type TrackerError,
  type TrackerFactory,
  type TrackerMilestone,
  type TrackerProject,
  type TrackerState,
  unknownMilestoneDetail,
} from "./tracker.ts";

/** Linear's page size limit. A list returns at most this many cards. */
export const PAGE = 250;

/** Milestones read per page of a project's milestone connection. */
const MILESTONE_PAGE = 50;

/** Cards asked for in one done-check request. */
const DONE_BATCH = 50;

/** Blocker relations read per card. A card with more is reported as incomplete. */
const BLOCKER_PAGE = 10;

/** Labels read per card. */
const LABEL_PAGE = 10;

/**
 * `inverseRelations` holds the relations where this card is the blocked one. Linear cannot
 * filter the connection by type, so a next page of any relation makes the blockers
 * incomplete. That is deliberate: a card with more than a page of relations is left off
 * the ready list rather than risk listing a blocked card.
 */
export const ISSUE_FIELDS = `identifier title url sortOrder priority state { id name type }
  createdAt
  updatedAt
  startedAt
  parent { identifier }
  labels(first: ${LABEL_PAGE}) { nodes { name } pageInfo { hasNextPage endCursor } }
  projectMilestone { id name sortOrder }
  project { id name }
  relations(first: ${BLOCKER_PAGE}) {
    nodes { type relatedIssue { identifier state { type } } }
    pageInfo { hasNextPage }
  }
  inverseRelations(first: ${BLOCKER_PAGE}) {
    nodes { type issue { identifier state { type } } }
    pageInfo { hasNextPage }
  }`;

const State = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  type: z.string().exactOptional(),
});
const Milestone = z.object({ id: z.string().min(1), name: z.string() });
const Relation = z.object({
  type: z.string(),
  issue: z.object({ identifier: LinearId, state: z.object({ type: z.string() }) }),
});
const IssueMilestone = Milestone.extend({ sortOrder: z.number().optional() });
const BlocksRelation = z.object({
  type: z.string(),
  relatedIssue: z.object({ identifier: LinearId, state: z.object({ type: z.string() }) }),
});
export const Issue = z.object({
  identifier: LinearId,
  title: z.string(),
  url: z.string(),
  sortOrder: z.number(),
  priority: z.number().int().min(0).max(4),
  state: State,
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  startedAt: z.string().nullish(),
  parent: z.object({ identifier: LinearId }).nullish(),
  labels: z
    .object({
      nodes: z.array(z.object({ name: z.string() })),
      pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }).optional(),
    })
    .optional(),
  projectMilestone: IssueMilestone.nullish(),
  project: z.object({ id: z.string().min(1), name: z.string() }).nullish(),
  relations: z
    .object({
      nodes: z.array(BlocksRelation),
      pageInfo: z.object({ hasNextPage: z.boolean() }),
    })
    .optional(),
  inverseRelations: z.object({
    nodes: z.array(Relation),
    pageInfo: z.object({ hasNextPage: z.boolean() }),
  }),
});

function milestoneWritten(
  written: z.infer<typeof MilestoneWrite>,
): Result<TrackerMilestone, TrackerError> {
  const milestone = written.projectMilestone;
  return written.success && milestone !== null
    ? ok(milestone)
    : err({ kind: "request-failed", detail: "Linear did not save the milestone" });
}

const TypedState = State.extend({ type: z.string() });
const StatesData = z.object({
  teams: z.object({
    nodes: z.array(z.object({ states: z.object({ nodes: z.array(TypedState) }) })),
  }),
});
const CreateTargetData = z.object({
  teams: z.object({
    nodes: z.array(
      z.object({ id: z.string().min(1), states: z.object({ nodes: z.array(TypedState) }) }),
    ),
  }),
  issueLabels: z
    .object({
      nodes: z.array(
        z.object({
          id: z.string().min(1),
          name: z.string(),
          team: z.object({ key: z.string() }).nullish(),
        }),
      ),
    })
    .optional(),
});
const MilestonePages = z.object({
  nodes: z.array(Milestone),
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
});
const MilestoneWrite = z.object({
  success: z.boolean(),
  projectMilestone: z
    .object({ id: z.string().min(1), name: z.string(), sortOrder: z.number() })
    .nullable(),
});
const MilestoneCreateData = z.object({ projectMilestoneCreate: MilestoneWrite });
const MilestoneUpdateData = z.object({ projectMilestoneUpdate: MilestoneWrite });
const MoreProjectMilestones = z.object({
  project: z.object({ projectMilestones: MilestonePages }).nullable(),
});
const ProjectData = z.object({
  projects: z.object({
    nodes: z.array(
      z.object({
        id: z.string().min(1),
        name: z.string(),
        projectMilestones: MilestonePages,
      }),
    ),
  }),
});
const CreateData = z.object({
  issueCreate: z.object({ success: z.boolean(), issue: Issue.nullable() }),
});
const UpdateData = z.object({
  issueUpdate: z.object({
    success: z.boolean(),
    issue: Issue.extend({ description: z.string().nullable() }).nullable(),
  }),
});
const CommentPage = z.object({
  nodes: z.array(z.object({ id: z.string(), body: z.string() })),
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
});
const MoreComments = z.object({ issue: z.object({ comments: CommentPage }).nullable() });
const IssueDetail = Issue.extend({
  description: z.string().nullable(),
  comments: CommentPage,
});
const LabelPages = z.object({
  issue: z
    .object({
      labels: z.object({
        nodes: z.array(z.object({ name: z.string() })),
        pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
      }),
    })
    .nullable(),
});
const IssueData = z.object({ issue: IssueDetail.nullable() });
const IssueUuidData = z.object({ issue: z.object({ id: z.string().min(1) }).nullable() });
const DoneAmongData = z.object({
  issues: z.object({ nodes: z.array(z.object({ identifier: LinearId })) }),
});
/** Each asked card by its alias: null when Linear has no such card. */
const DoneAmongCardsData = z.record(
  z.string(),
  z
    .object({
      identifier: LinearId,
      state: z.object({ id: z.string(), name: z.string(), type: z.string().optional() }),
    })
    .nullable(),
);
const PriorityData = z.object({
  issueUpdate: z.object({ success: z.boolean(), issue: z.looseObject({}).nullable() }),
});
const CardProjectData = z.object({
  issue: z
    .object({ project: z.object({ id: z.string().min(1), name: z.string() }).nullable() })
    .nullable(),
});
const BlockersPage = z.object({
  issue: z
    .object({
      inverseRelations: z.object({
        nodes: z.array(
          z.object({
            type: z.string(),
            issue: z.object({ identifier: LinearId, state: z.object({ name: z.string() }) }),
          }),
        ),
        pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
      }),
    })
    .nullable(),
});
const DocumentData = z.object({
  document: z
    .object({ title: z.string(), content: z.string().nullable(), updatedAt: z.string().min(1) })
    .nullable(),
});

const ChildrenData = z.object({
  issue: z
    .object({ children: z.object({ nodes: z.array(z.object({ id: z.string() })) }) })
    .nullable(),
});
const RelationPage = z.object({
  issue: z
    .object({
      id: z.string().min(1),
      relations: z.object({
        nodes: z.array(
          z.object({
            id: z.string().min(1),
            type: z.string(),
            relatedIssue: z.object({ id: z.string().min(1), identifier: z.string() }),
          }),
        ),
        pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
      }),
    })
    .nullable(),
});
const RelationWrite = z.object({ success: z.boolean() });
const RelationCreateData = z.object({ issueRelationCreate: RelationWrite });
const RelationDeleteData = z.object({ issueRelationDelete: RelationWrite });
const CommentData = z.object({
  commentCreate: z.object({
    success: z.boolean(),
    comment: z
      .object({ id: z.string().min(1) })
      .nullable()
      .optional(),
  }),
});
const MilestonesData = z.object({
  issue: z
    .object({
      id: z.string().min(1),
      project: z
        .object({
          projectMilestones: z.object({
            nodes: z.array(Milestone),
            pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
          }),
        })
        .nullable(),
    })
    .nullable(),
});
type MilestonePage = {
  readonly nodes: readonly z.infer<typeof Milestone>[];
  readonly pageInfo: {
    readonly hasNextPage: boolean;
    readonly endCursor?: string | null | undefined;
  };
};
const PageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() });
const IssuePages = z.object({
  issues: z.object({ nodes: z.array(Issue), pageInfo: PageInfo }),
});
const CardTimesPages = z.object({
  issues: z.object({
    nodes: z.array(z.object({ identifier: z.string().min(1), updatedAt: z.string().min(1) })),
    pageInfo: PageInfo,
  }),
});
const ProjectsData = z.object({
  projects: z.object({
    nodes: z.array(z.object({ id: z.string().min(1), name: z.string(), url: z.string() })),
    pageInfo: PageInfo,
  }),
});
const ProjectMilestonesData = z.object({
  project: z
    .object({
      projectMilestones: z.object({
        nodes: z.array(
          z.object({ id: z.string().min(1), name: z.string(), sortOrder: z.number() }),
        ),
        pageInfo: PageInfo,
      }),
    })
    .nullable(),
});
const OpenMilestonesData = z.object({
  project: z
    .object({
      projectMilestones: z.object({
        nodes: z.array(
          z.object({
            id: z.string().min(1),
            name: z.string(),
            sortOrder: z.number(),
            issues: z.object({ nodes: z.array(z.object({ identifier: z.string() })) }),
          }),
        ),
        pageInfo: PageInfo,
      }),
    })
    .nullable(),
});
const MoveData = z.object({
  issueUpdate: z.object({ success: z.boolean(), issue: Issue.nullable() }),
});

/**
 * Linear multiplies nested page sizes into a query's complexity (limit 10000), so the
 * team lookup asks for one team and the states page stays small.
 */
export const STATES_QUERY = `query DevdStates($team: String!) {
  teams(first: 1, filter: { key: { eq: $team } }) { nodes { states(first: 100) { nodes { id name type } } } }
}`;

function kindOf(issue: z.infer<typeof Issue>): "bug" | "feature" | null {
  const names = (issue.labels?.nodes ?? []).map((l) => l.name.toLowerCase());
  if (names.includes("bug")) return "bug";
  return names.includes("feature") ? "feature" : null;
}

export function toCard(issue: z.infer<typeof Issue>): TrackerCard {
  const blocks: TrackerBlocked[] = (issue.relations?.nodes ?? [])
    .filter((r) => r.type === "blocks")
    .map((r) => {
      const type = r.relatedIssue.state.type;
      return {
        id: r.relatedIssue.identifier,
        open: !isClosedType(type),
        started: type === "started",
      };
    });
  return {
    id: issue.identifier,
    title: issue.title,
    url: issue.url,
    state: issue.state,
    rank: issue.sortOrder,
    priority: issue.priority,
    blockedBy: issue.inverseRelations.nodes
      .filter((r) => r.type === "blocks")
      .map((r) => ({
        id: r.issue.identifier,
        done: isClosedType(r.issue.state.type),
        canceled: r.issue.state.type === "canceled",
      })),
    blockersComplete: !issue.inverseRelations.pageInfo.hasNextPage,
    milestone: issue.projectMilestone?.name ?? null,
    milestoneId: issue.projectMilestone?.id ?? null,
    project: issue.project?.name ?? null,
    createdAt: issue.createdAt === undefined ? 0 : Date.parse(issue.createdAt),
    ...(Date.parse(issue.updatedAt ?? "") > 0
      ? { updatedAt: Date.parse(issue.updatedAt ?? "") }
      : {}),
    ...(issue.startedAt == null ? {} : { startedAt: Date.parse(issue.startedAt) }),
    ...(issue.parent == null ? {} : { parent: issue.parent.identifier }),
    milestoneOrder: issue.projectMilestone?.sortOrder ?? null,
    kind: kindOf(issue),
    labels: (issue.labels?.nodes ?? []).map((l) => l.name),
    projectId: issue.project?.id ?? null,
    blocks,
    blocksComplete: !(issue.relations?.pageInfo.hasNextPage ?? false),
  };
}

/**
 * Linear answers an unknown identifier with an "Entity not found" error rather than
 * null; both mean the card does not exist.
 */
function failure(e: unknown, id: LinearId | null): TrackerError {
  const detail = e instanceof Error ? e.message : String(e);
  return id !== null && /entity not found/i.test(detail)
    ? { kind: "not-found", id }
    : { kind: "request-failed", detail };
}

/** Sends one GraphQL request and answers the response `data`. It throws on failure. */
export type Send = (query: string, variables: Record<string, unknown>) => Promise<unknown>;

/**
 * The Linear adapter for one connection. Each call is one GraphQL request through
 * @linear/sdk (a comment takes two), scoped to the connection's team by its key, and
 * every response is parsed with Zod.
 */
class LinearTracker implements Tracker {
  readonly #send: Send;
  readonly #team: string;
  /** Every team the project reads, in order; the connection's `team` alone unless the project lists more. */
  readonly #teams: readonly string[];
  readonly #explicit: boolean;
  readonly #states: LinearConnection["states"];
  readonly #logger: Logger | undefined;
  readonly #clock: Clock;
  readonly #keySource: (() => "env" | "poll" | "key-file" | undefined) | undefined;
  readonly #credentialKind: (() => "app" | "api-key") | undefined;

  constructor(
    connection: LinearConnection,
    send: Send,
    logger?: Logger,
    clock: Clock = systemClock,
    keySource?: () => "env" | "poll" | "key-file" | undefined,
    credentialKind?: () => "app" | "api-key",
  ) {
    this.#keySource = keySource;
    this.#credentialKind = credentialKind;
    this.#send = send;
    this.#team = connection.team;
    this.#teams = connection.teams ?? [connection.team];
    this.#explicit = connection.teams !== undefined;
    this.#states = connection.states;
    this.#logger = logger;
    this.#clock = clock;
  }

  /** Writes the record of one request. A failed write never changes the request. */
  #record(
    query: string,
    start: number,
    outcome: "ok" | "not-found" | "request-failed" | "bad-response",
  ): void {
    if (this.#logger === undefined) return;
    const source = this.#keySource?.();
    const step = currentCallContext()?.step;
    const marks = /DevdCards\b/.test(query) ? currentListMarks() : undefined;
    try {
      this.#logger.log({
        kind: "tracker_call",
        operation: /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "unnamed",
        duration_ms: Math.max(0, this.#clock.now() - start),
        outcome,
        scope: currentCallScope()?.label ?? null,
        ...(step === null || step === undefined ? {} : { step }),
        ...(source === undefined ? {} : { key_source: source }),
        ...(marks === undefined ? {} : { closed_states: marks.closed, changed_since: marks.since }),
      });
    } catch {
      // The record is best effort.
    }
  }

  async #request<S extends z.ZodType>(
    query: string,
    variables: Record<string, unknown>,
    schema: S,
    id: LinearId | null = null,
  ): Promise<Result<z.output<S>, TrackerError>> {
    const start = this.#clock.now();
    let data: unknown;
    try {
      data = await timedRequest(() => this.#send(query, variables));
    } catch (e) {
      const failed = failure(e, id);
      this.#record(query, start, failed.kind === "not-found" ? "not-found" : "request-failed");
      return err(failed);
    }
    const parsed = schema.safeParse(data);
    this.#record(query, start, parsed.success ? "ok" : "bad-response");
    return parsed.success
      ? ok(parsed.data)
      : err({ kind: "bad-response", detail: z.prettifyError(parsed.error) });
  }

  /** Whether the project lists its teams, even if only one: a card of an unlisted team is refused. */
  get #listed(): boolean {
    return this.#explicit;
  }

  /** Whether the project reads more than the connection's own team. */
  get #many(): boolean {
    return this.#teams.length > 1 || this.#teams[0] !== this.#team;
  }

  /**
   * The state as the rest of devd names it. A team other than the connection's own may
   * name its states differently: a state whose name the connection does not use stands for
   * the devd state of its Linear type (unstarted is ready, started is in progress, or in review when its name says review). The
   * connection's own team and a state without a type keep their names.
   */
  #named<S extends { name: string; type?: string | undefined }>(team: string, state: S): S {
    if (!this.#many || team === this.#team || state.type === undefined) return state;
    const s = this.#states;
    const used = [
      s.backlog ?? "Backlog",
      s.todo ?? "Todo",
      s.ready,
      s.in_progress,
      s.in_review,
      s.done,
    ];
    const canceled = s.canceled ?? "Canceled";
    if ([...used, canceled].includes(state.name)) return state;
    const name = {
      backlog: s.backlog ?? "Backlog",
      unstarted: s.ready,
      // A started state that names review is the review state; any other is in progress.
      started: /review/i.test(state.name) ? s.in_review : s.in_progress,
      completed: s.done,
      canceled,
    }[state.type];
    return name === undefined ? state : { ...state, name };
  }

  #card(issue: z.infer<typeof Issue>): TrackerCard {
    const card = toCard(issue);
    const team = issue.identifier.slice(0, issue.identifier.lastIndexOf("-"));
    const state = this.#named(team, issue.state);
    return state === issue.state ? card : { ...card, state };
  }

  async viewer(): Promise<Result<{ name: string; credential: "app" | "api-key" }, TrackerError>> {
    const res = await this.#request(
      "query DevdViewer { viewer { name } }",
      {},
      z.object({ viewer: z.object({ name: z.string() }) }),
    );
    // The kind is read after the request: it is the one that request used.
    return res.ok
      ? ok({ name: res.value.viewer.name, credential: this.#credentialKind?.() ?? "api-key" })
      : res;
  }

  /** Per state id of the last read of the team's states: true when the state closes a card. */
  #stateTypes: Map<string, boolean> | undefined;

  async states(team?: string): Promise<Result<TrackerState[], TrackerError>> {
    const res = await this.#readStates(team);
    if (res.ok && team === undefined) {
      const { done, canceled } = this.#states;
      this.#stateTypes = new Map(
        res.value.map((st) => [
          st.id,
          isClosedType(st.type) || st.name === done || st.name === (canceled ?? "Canceled"),
        ]),
      );
    }
    return res;
  }

  async #readStates(team?: string): Promise<Result<TrackerState[], TrackerError>> {
    if (team !== undefined) {
      // One team by key, with its own names and the key on each state; listed or not.
      const res = await this.#request(STATES_QUERY, { team }, StatesData);
      if (!res.ok) return res;
      const found = res.value.teams.nodes[0];
      return found === undefined
        ? err({ kind: "request-failed", detail: `no team with key ${team}` })
        : ok(found.states.nodes.map((st) => ({ ...st, team })));
    }
    if (!this.#many) {
      const res = await this.#request(STATES_QUERY, { team: this.#team }, StatesData);
      if (!res.ok) return res;
      const team = res.value.teams.nodes[0];
      return team === undefined
        ? err({ kind: "request-failed", detail: `no team with key ${this.#team}` })
        : ok(team.states.nodes);
    }
    // One team at a time, and no list at all when any listed team is unknown.
    const all: TrackerState[] = [];
    for (const key of this.#teams) {
      const res = await this.#request(STATES_QUERY, { team: key }, StatesData);
      if (!res.ok) return res;
      const team = res.value.teams.nodes[0];
      if (team === undefined) {
        return err({ kind: "request-failed", detail: `no team with key ${key}` });
      }
      all.push(...team.states.nodes.map((st) => ({ ...this.#named(key, st), team: key })));
    }
    return ok(all);
  }

  async card(id: LinearId): Promise<Result<TrackerCardDetail, TrackerError>> {
    const res = await this.#request(
      `query DevdCard($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} description comments(first: ${PAGE}) { nodes { id body } pageInfo { hasNextPage endCursor } } } }`,
      { id },
      IssueData,
      id,
    );
    if (!res.ok) return res;
    if (res.value.issue === null) return err({ kind: "not-found", id });
    const whole = await this.#withLabels(res.value.issue);
    if (!whole.ok) return whole;
    const issue = { ...res.value.issue, ...whole.value };
    // Linear answers an old id of a moved card with the card; its current team must be listed.
    const team = issue.identifier.slice(0, issue.identifier.lastIndexOf("-"));
    if (this.#listed && !this.#teams.includes(team)) {
      return err({
        kind: "request-failed",
        detail: `${id} is a card of team ${team}, which this project does not list`,
      });
    }
    const comments = issue.comments.nodes.map((c) => c.body);
    const commentIds = issue.comments.nodes.map((c) => c.id);
    let page = issue.comments.pageInfo;
    while (page.hasNextPage && page.endCursor !== null) {
      const more = await this.#request(
        `query DevdComments($id: String!, $after: String!) { issue(id: $id) { comments(first: ${PAGE}, after: $after) { nodes { id body } pageInfo { hasNextPage endCursor } } } }`,
        { id, after: page.endCursor },
        MoreComments,
        id,
      );
      if (!more.ok) return more;
      if (more.value.issue === null) return err({ kind: "not-found", id });
      comments.push(...more.value.issue.comments.nodes.map((c) => c.body));
      commentIds.push(...more.value.issue.comments.nodes.map((c) => c.id));
      page = more.value.issue.comments.pageInfo;
    }
    return ok({
      ...this.#card(issue),
      description: unescapeFromTracker(issue.description ?? ""),
      comments,
      commentIds,
      updatedAt: Date.parse(issue.updatedAt ?? "") || 0,
      ...(issue.project === undefined ? { projectMissing: true } : {}),
    });
  }

  /**
   * The issue with every label: the scope rule matches any label of the card, so a label beyond
   * the first page counts.
   */
  async #withLabels(
    issue: z.infer<typeof Issue>,
  ): Promise<Result<z.infer<typeof Issue>, TrackerError>> {
    const first = issue.labels;
    if (first?.pageInfo?.hasNextPage !== true) return ok(issue);
    const rest = await this.#allPages("label", async (after) => {
      const res = await this.#request(
        `query DevdLabels($id: String!, $after: String) {
          issue(id: $id) { labels(first: ${PAGE}, after: $after) { nodes { name } pageInfo { hasNextPage endCursor } } }
        }`,
        { id: issue.identifier, after },
        LabelPages,
        issue.identifier,
      );
      if (!res.ok) return res;
      const labels = res.value.issue?.labels;
      if (labels === undefined) return err({ kind: "not-found", id: issue.identifier });
      if (!labels.pageInfo.hasNextPage) return ok({ nodes: labels.nodes, next: null });
      return labels.pageInfo.endCursor == null
        ? err({ kind: "bad-response", detail: "label page has no end cursor" })
        : ok({ nodes: labels.nodes, next: labels.pageInfo.endCursor });
    });
    if (!rest.ok) return rest;
    return ok({ ...issue, labels: { nodes: [...first.nodes, ...rest.value] } });
  }

  /** `#withLabels` for each issue of a list. */
  async #allLabels(
    issues: readonly z.infer<typeof Issue>[],
  ): Promise<Result<z.infer<typeof Issue>[], TrackerError>> {
    const done: z.infer<typeof Issue>[] = [];
    for (const issue of issues) {
      const full = await this.#withLabels(issue);
      if (!full.ok) return full;
      done.push(full.value);
    }
    return ok(done);
  }

  /**
   * Reads every page of a connection. A cursor that was already used is a bad reply, so
   * a reply that repeats one cannot loop.
   */
  async #allPages<T>(
    what: string,
    page: (
      after: string | null,
    ) => Promise<Result<{ nodes: T[]; next: string | null }, TrackerError>>,
  ): Promise<Result<T[], TrackerError>> {
    const all: T[] = [];
    const used = new Set<string>();
    let after: string | null = null;
    for (;;) {
      const res = await page(after);
      if (!res.ok) return res;
      all.push(...res.value.nodes);
      const next = res.value.next;
      if (next === null) return ok(all);
      if (used.has(next)) {
        return err({ kind: "bad-response", detail: `${what} page repeats cursor ${next}` });
      }
      used.add(next);
      after = next;
    }
  }

  projects(): Promise<Result<TrackerProject[], TrackerError>> {
    return this.#allPages("project", async (after) => {
      const res = await this.#request(
        `query DevdProjects($after: String) {
          projects(first: ${MILESTONE_PAGE}, after: $after) {
            nodes { id name url } pageInfo { hasNextPage endCursor }
          }
        }`,
        { after },
        ProjectsData,
      );
      if (!res.ok) return res;
      const { nodes, pageInfo } = res.value.projects;
      if (!pageInfo.hasNextPage) return ok({ nodes, next: null });
      return pageInfo.endCursor == null
        ? err({ kind: "bad-response", detail: "project page has no end cursor" })
        : ok({ nodes, next: pageInfo.endCursor });
    });
  }

  async milestones(projectId: string): Promise<Result<TrackerMilestone[], TrackerError>> {
    const all = await this.#allPages("milestone", async (after) => {
      const res = await this.#request(
        `query DevdProjectMilestoneList($id: String!, $after: String) {
          project(id: $id) { projectMilestones(first: ${MILESTONE_PAGE}, after: $after) {
            nodes { id name sortOrder } pageInfo { hasNextPage endCursor }
          } }
        }`,
        { id: projectId, after },
        ProjectMilestonesData,
      );
      if (!res.ok) return res;
      const project = res.value.project;
      if (project === null) {
        return err({ kind: "request-failed", detail: `project ${projectId} not found` });
      }
      const { nodes, pageInfo } = project.projectMilestones;
      if (!pageInfo.hasNextPage) return ok({ nodes, next: null });
      return pageInfo.endCursor == null
        ? err({ kind: "bad-response", detail: "milestone page has no end cursor" })
        : ok({ nodes, next: pageInfo.endCursor });
    });
    return all.ok ? ok(all.value.sort((a, b) => a.sortOrder - b.sortOrder)) : all;
  }

  async openMilestones(projectId: string): Promise<Result<TrackerMilestone[], TrackerError>> {
    const all = await this.#allPages("milestone", async (after) => {
      const res = await this.#request(
        `query DevdOpenMilestones($id: String!, $after: String) {
          project(id: $id) { projectMilestones(first: ${MILESTONE_PAGE}, after: $after) {
            nodes { id name sortOrder issues(first: 1, filter: { state: { type: { nin: [${CLOSED_TYPES.map((t) => JSON.stringify(t)).join(", ")}] } } }) { nodes { identifier } } }
            pageInfo { hasNextPage endCursor }
          } }
        }`,
        { id: projectId, after },
        OpenMilestonesData,
      );
      if (!res.ok) return res;
      const project = res.value.project;
      if (project === null) {
        return err({ kind: "request-failed", detail: `project ${projectId} not found` });
      }
      const { nodes, pageInfo } = project.projectMilestones;
      const open = nodes.filter((m) => m.issues.nodes.length > 0);
      if (!pageInfo.hasNextPage) return ok({ nodes: open, next: null });
      return pageInfo.endCursor == null
        ? err({ kind: "bad-response", detail: "milestone page has no end cursor" })
        : ok({ nodes: open, next: pageInfo.endCursor });
    });
    return all.ok
      ? ok(
          all.value
            .map(({ id, name, sortOrder }) => ({ id, name, sortOrder }))
            .sort((a, b) => a.sortOrder - b.sortOrder),
        )
      : all;
  }

  async createMilestone(
    projectId: string,
    name: string,
    sortOrder: number,
  ): Promise<Result<TrackerMilestone, TrackerError>> {
    const res = await this.#request(
      `mutation DevdMilestoneCreate($input: ProjectMilestoneCreateInput!) {
        projectMilestoneCreate(input: $input) { success projectMilestone { id name sortOrder } }
      }`,
      { input: { projectId, name, sortOrder } },
      MilestoneCreateData,
    );
    return res.ok ? milestoneWritten(res.value.projectMilestoneCreate) : res;
  }

  async updateMilestone(
    milestoneId: string,
    change: { name?: string; sortOrder?: number },
  ): Promise<Result<TrackerMilestone, TrackerError>> {
    const input: { name?: string; sortOrder?: number } = {};
    if (change.name !== undefined) input.name = change.name;
    if (change.sortOrder !== undefined) input.sortOrder = change.sortOrder;
    const res = await this.#request(
      `mutation DevdMilestoneUpdate($id: String!, $input: ProjectMilestoneUpdateInput!) {
        projectMilestoneUpdate(id: $id, input: $input) { success projectMilestone { id name sortOrder } }
      }`,
      { id: milestoneId, input },
      MilestoneUpdateData,
    );
    return res.ok ? milestoneWritten(res.value.projectMilestoneUpdate) : res;
  }

  /** The query filter of the team's cards in the given states. */
  #cardFilter(stateIds: readonly string[]): Record<string, unknown> {
    const filter: Record<string, unknown> = {
      team: { key: this.#many ? { in: [...this.#teams] } : { eq: this.#team } },
      state: { id: { in: [...stateIds] } },
    };
    return filter;
  }

  async openCardTimes(
    stateIds: readonly string[],
    pageSize = PAGE,
  ): Promise<Result<CardTimes, TrackerError>> {
    const first = Math.max(1, Math.min(PAGE, Math.floor(pageSize)));
    const filter = this.#cardFilter(stateIds);
    let pages = 0;
    const all = await this.#allPages("card", async (after) => {
      const res = await this.#request(
        `query DevdCardTimes($filter: IssueFilter!, $after: String) {
          issues(first: ${first}, after: $after, filter: $filter) {
            nodes { identifier updatedAt } pageInfo { hasNextPage endCursor }
          }
        }`,
        { filter, after },
        CardTimesPages,
      );
      if (!res.ok) return res;
      pages++;
      const { nodes, pageInfo } = res.value.issues;
      if (!pageInfo.hasNextPage) return ok({ nodes, next: null });
      return pageInfo.endCursor == null
        ? err({ kind: "bad-response", detail: "card page has no end cursor" })
        : ok({ nodes, next: pageInfo.endCursor });
    });
    if (!all.ok) return all;
    return ok({
      cards: all.value.map((n) => ({ id: n.identifier, updatedAt: Date.parse(n.updatedAt) })),
      pages,
    });
  }

  /**
   * The marks of a card-list request for the log. A caller that gave none (a command that reads
   * on its own) gets them from the states this tracker last read: a set holds closed states when
   * one of its ids is a closed state; with no states read yet it is taken as holding them.
   */
  #marksOf(stateIds: readonly string[], updatedSince: number | undefined) {
    const known = this.#stateTypes;
    const closed = known === undefined || stateIds.some((id) => known.get(id) !== false);
    return { closed, since: updatedSince !== undefined };
  }

  async cardsInStates(
    stateIds: readonly string[],
    updatedSince?: number,
  ): Promise<Result<TrackerCard[], TrackerError>> {
    if (currentListMarks() === undefined)
      return inListMarks(this.#marksOf(stateIds, updatedSince), () =>
        this.cardsInStates(stateIds, updatedSince),
      );
    const filter = this.#cardFilter(stateIds);
    if (updatedSince !== undefined) filter.updatedAt = { gt: new Date(updatedSince).toISOString() };
    const all = await this.#allPages("card", async (after) => {
      const res = await this.#request(
        `query DevdCards($filter: IssueFilter!, $after: String) {
          issues(first: ${PAGE}, after: $after, filter: $filter) {
            nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor }
          }
        }`,
        { filter, after },
        IssuePages,
      );
      if (!res.ok) return res;
      const { nodes, pageInfo } = res.value.issues;
      if (!pageInfo.hasNextPage) return ok({ nodes, next: null });
      return pageInfo.endCursor == null
        ? err({ kind: "bad-response", detail: "card page has no end cursor" })
        : ok({ nodes, next: pageInfo.endCursor });
    });
    if (!all.ok) return all;
    const full = await this.#allLabels(all.value);
    return full.ok ? ok(full.value.map((i) => this.#card(i))) : full;
  }

  /**
   * The ids among `ids` whose card is in its own team's Done state. A project of one team
   * and a given `doneStateId` filter by that id. Otherwise each card is asked for by the id
   * it was given (Linear answers an old id of a moved card with the card), and its state
   * name must be the configured done name in the card's team. The ids returned are the
   * ones asked for.
   */
  async doneAmong(
    ids: readonly LinearId[],
    doneStateId?: string,
  ): Promise<Result<LinearId[], TrackerError>> {
    if (this.#many || doneStateId === undefined) return this.#doneAmongCards(ids);
    const prefix = `${this.#team}-`;
    const numbers = [
      ...new Set(
        ids.filter((id) => id.startsWith(prefix)).map((id) => Number(id.slice(prefix.length))),
      ),
    ];
    const done: LinearId[] = [];
    for (let at = 0; at < numbers.length; at += PAGE) {
      const res = await this.#request(
        `query DevdDoneAmong($team: String!, $numbers: [Float!]!, $done: ID!) {
          issues(first: ${PAGE}, filter: { team: { key: { eq: $team } }, number: { in: $numbers }, state: { id: { eq: $done } } }) {
            nodes { identifier }
          }
        }`,
        { team: this.#team, numbers: numbers.slice(at, at + PAGE), done: doneStateId },
        DoneAmongData,
      );
      if (!res.ok) return res;
      done.push(...res.value.issues.nodes.map((n) => n.identifier));
    }
    const asked = new Set<string>(ids);
    return ok(done.filter((id) => asked.has(id)));
  }

  async #doneAmongCards(ids: readonly LinearId[]): Promise<Result<LinearId[], TrackerError>> {
    const asked = [...new Set<LinearId>(ids)];
    const done: LinearId[] = [];
    for (let at = 0; at < asked.length; at += DONE_BATCH) {
      const batch = asked.slice(at, at + DONE_BATCH);
      const found = await this.#doneBatch(batch);
      if (!found.ok) return found;
      done.push(...found.value);
    }
    return ok(done);
  }

  /** One request for a batch; when Linear has no such card for one of them, one request each. */
  async #doneBatch(batch: readonly LinearId[]): Promise<Result<LinearId[], TrackerError>> {
    const variables = Object.fromEntries(batch.map((id, i) => [`id${i}`, id]));
    const declared = batch.map((_, i) => `$id${i}: String!`).join(", ");
    const fields = batch
      .map((_, i) => `c${i}: issue(id: $id${i}) { identifier state { id name type } }`)
      .join("\n");
    const res = await this.#request(
      `query DevdDoneAmong(${declared}) {\n${fields}\n}`,
      variables,
      DoneAmongCardsData,
      // Linear answers "Entity not found" for the whole request when one card is missing:
      // the first id marks the answer as not-found so that the batch is retried per card.
      batch[0] ?? null,
    );
    if (!res.ok) {
      if (res.error.kind !== "not-found" || batch.length === 1) {
        return res.error.kind === "not-found" && batch.length === 1 ? ok([]) : res;
      }
      const done: LinearId[] = [];
      for (const id of batch) {
        const one = await this.#doneBatch([id]);
        if (!one.ok) return one;
        done.push(...one.value);
      }
      return ok(done);
    }
    const done: LinearId[] = [];
    batch.forEach((id, i) => {
      const issue = res.value[`c${i}`];
      if (issue === null || issue === undefined) return;
      const team = issue.identifier.slice(0, issue.identifier.lastIndexOf("-"));
      if (this.#named(team, issue.state).name === this.#states.done) done.push(id);
    });
    return ok(done);
  }

  async cardsOfProject(projectId: string): Promise<Result<TrackerCard[], TrackerError>> {
    const all = await this.#allPages("card", async (after) => {
      const res = await this.#request(
        `query DevdProjectCards($project: ID!, $after: String) {
          issues(first: ${PAGE}, after: $after, filter: { project: { id: { eq: $project } } }) {
            nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor }
          }
        }`,
        { project: projectId, after },
        IssuePages,
      );
      if (!res.ok) return res;
      const { nodes, pageInfo } = res.value.issues;
      if (!pageInfo.hasNextPage) return ok({ nodes, next: null });
      return pageInfo.endCursor == null
        ? err({ kind: "bad-response", detail: "card page has no end cursor" })
        : ok({ nodes, next: pageInfo.endCursor });
    });
    if (!all.ok) return all;
    const full = await this.#allLabels(all.value);
    return full.ok ? ok(full.value.map((i) => this.#card(i))) : full;
  }

  /** commentCreate takes the issue's UUID, so the identifier is looked up first. */
  async comment(id: LinearId, body: string): Promise<Result<string, TrackerError>> {
    const found = await this.#request(
      "query DevdIssueUuid($id: String!) { issue(id: $id) { id } }",
      { id },
      IssueUuidData,
      id,
    );
    if (!found.ok) return found;
    if (found.value.issue === null) return err({ kind: "not-found", id });
    const res = await this.#request(
      `mutation DevdComment($issue: String!, $body: String!) {
        commentCreate(input: { issueId: $issue, body: $body }) { success comment { id } }
      }`,
      { issue: found.value.issue.id, body },
      CommentData,
      id,
    );
    if (!res.ok) return res;
    const made = res.value.commentCreate;
    return made.success && made.comment != null
      ? ok(made.comment.id)
      : err({ kind: "request-failed", detail: "Linear did not create the comment" });
  }

  async cardProject(id: LinearId): Promise<Result<CardProject | null, TrackerError>> {
    const res = await this.#request(
      "query DevdCardProject($id: String!) { issue(id: $id) { project { id name } } }",
      { id },
      CardProjectData,
      id,
    );
    if (!res.ok) return res;
    const issue = res.value.issue;
    return issue === null ? err({ kind: "not-found", id }) : ok(issue.project ?? null);
  }

  async document(id: string): Promise<Result<TrackerDocument, TrackerError>> {
    const res = await this.#request(
      "query DevdDocument($id: String!) { document(id: $id) { title content updatedAt } }",
      { id },
      DocumentData,
    );
    if (!res.ok) return res;
    const doc = res.value.document;
    if (doc === null)
      return err({ kind: "request-failed", detail: `no document ${id}`, noCard: true });
    return ok({ title: doc.title, content: doc.content ?? "", updatedAt: doc.updatedAt });
  }

  async hasSubIssues(id: LinearId): Promise<Result<boolean, TrackerError>> {
    const res = await this.#request(
      "query DevdSubIssues($id: String!) { issue(id: $id) { children(first: 1) { nodes { id } } } }",
      { id },
      ChildrenData,
      id,
    );
    if (!res.ok) return res;
    const issue = res.value.issue;
    return issue === null ? err({ kind: "not-found", id }) : ok(issue.children.nodes.length > 0);
  }

  async blockedBy(id: LinearId): Promise<Result<BaseCard[], TrackerError>> {
    const pages = await this.#allPages("blocker", async (after) => {
      const res = await this.#request(
        `query DevdBlockedBy($id: String!, $after: String) {
          issue(id: $id) { inverseRelations(first: ${PAGE}, after: $after) {
            nodes { type issue { identifier state { name } } } pageInfo { hasNextPage endCursor }
          } }
        }`,
        { id, after },
        BlockersPage,
        id,
      );
      if (!res.ok) return res;
      const issue = res.value.issue;
      if (issue === null) return err({ kind: "not-found", id });
      const { nodes, pageInfo } = issue.inverseRelations;
      const bases = nodes
        .filter((n) => n.type === "blocks")
        .map((n) => ({ id: n.issue.identifier, state: n.issue.state.name }));
      if (!pageInfo.hasNextPage) return ok({ nodes: bases, next: null });
      return pageInfo.endCursor == null
        ? err({ kind: "bad-response", detail: "blocker page has no end cursor" })
        : ok({ nodes: bases, next: pageInfo.endCursor });
    });
    return pages;
  }

  /**
   * Reads the card's relations through all pages. Returns the card's UUID and the id of
   * its `blocks` relation to `other`, or null when it has none. A failed page fails the read.
   */
  async #findBlocks(
    id: LinearId,
    other: LinearId,
  ): Promise<Result<{ uuid: string; relation: string | null }, TrackerError>> {
    let uuid: string | null = null;
    let relation: string | null = null;
    const pages = await this.#allPages("relation", async (after) => {
      const res = await this.#request(
        `query DevdRelations($id: String!, $after: String) {
          issue(id: $id) { id relations(first: 50, after: $after) { nodes { id type relatedIssue { id identifier } } pageInfo { hasNextPage endCursor } } }
        }`,
        { id, after },
        RelationPage,
        id,
      );
      if (!res.ok) return res;
      const issue = res.value.issue;
      if (issue === null) return err({ kind: "not-found", id });
      uuid = issue.id;
      const { nodes, pageInfo } = issue.relations;
      relation ??=
        nodes.find((n) => n.type === "blocks" && n.relatedIssue.identifier === other)?.id ?? null;
      // A match ends the read: later pages cannot change the answer.
      if (relation !== null || !pageInfo.hasNextPage) return ok({ nodes: [], next: null });
      return pageInfo.endCursor == null
        ? err({ kind: "bad-response", detail: "relation page has no end cursor" })
        : ok({ nodes: [], next: pageInfo.endCursor });
    });
    if (!pages.ok) return pages;
    return uuid === null ? err({ kind: "not-found", id }) : ok({ uuid, relation });
  }

  async addBlocks(
    id: LinearId,
    other: LinearId,
  ): Promise<Result<"written" | "unchanged", TrackerError>> {
    const found = await this.#findBlocks(id, other);
    if (!found.ok) return found;
    if (found.value.relation !== null) return ok("unchanged");
    const target = await this.#request(
      "query DevdIssueUuid($id: String!) { issue(id: $id) { id } }",
      { id: other },
      IssueUuidData,
      other,
    );
    if (!target.ok) return target;
    if (target.value.issue === null) return err({ kind: "not-found", id: other });
    const res = await this.#request(
      `mutation DevdBlocks($issue: String!, $related: String!) {
        issueRelationCreate(input: { issueId: $issue, relatedIssueId: $related, type: blocks }) { success }
      }`,
      { issue: found.value.uuid, related: target.value.issue.id },
      RelationCreateData,
      id,
    );
    if (!res.ok) return res;
    return res.value.issueRelationCreate.success
      ? ok("written")
      : err({ kind: "request-failed", detail: "Linear did not create the relation" });
  }

  async removeBlocks(
    id: LinearId,
    other: LinearId,
  ): Promise<Result<"written" | "unchanged", TrackerError>> {
    const found = await this.#findBlocks(id, other);
    if (!found.ok) return found;
    if (found.value.relation === null) return ok("unchanged");
    const res = await this.#request(
      `mutation DevdUnblock($relation: String!) {
        issueRelationDelete(id: $relation) { success }
      }`,
      { relation: found.value.relation },
      RelationDeleteData,
      id,
    );
    if (!res.ok) return res;
    return res.value.issueRelationDelete.success
      ? ok("written")
      : err({ kind: "request-failed", detail: "Linear did not delete the relation" });
  }

  async setPriority(id: LinearId, level: PriorityLevel): Promise<Result<void, TrackerError>> {
    const res = await this.#request(
      `mutation DevdPriority($id: String!, $priority: Int!) {
        issueUpdate(id: $id, input: { priority: $priority }) { success issue { id } }
      }`,
      { id, priority: PRIORITY_LEVELS.indexOf(level) },
      PriorityData,
      id,
    );
    if (!res.ok) return res;
    const { success, issue } = res.value.issueUpdate;
    return success && issue !== null
      ? ok(undefined)
      : err({ kind: "request-failed", detail: "Linear did not set the priority" });
  }

  async setState(id: LinearId, stateId: string): Promise<Result<TrackerCard, TrackerError>> {
    const res = await this.#request(
      `mutation DevdMove($id: String!, $state: String!) {
        issueUpdate(id: $id, input: { stateId: $state }) { success issue { ${ISSUE_FIELDS} } }
      }`,
      { id, state: stateId },
      MoveData,
      id,
    );
    if (!res.ok) return res;
    const { success, issue } = res.value.issueUpdate;
    return success && issue !== null
      ? ok(this.#card(issue))
      : err({ kind: "request-failed", detail: "Linear did not move the card" });
  }

  async updateCard(
    id: LinearId,
    input: { title?: string; description: string },
  ): Promise<Result<TrackerCard & { readonly description: string }, TrackerError>> {
    const res = await this.#request(
      `mutation DevdEdit($id: String!, $description: String!${input.title === undefined ? "" : ", $title: String!"}) {
        issueUpdate(id: $id, input: { description: $description${input.title === undefined ? "" : ", title: $title"} }) { success issue { ${ISSUE_FIELDS} description } }
      }`,
      {
        id,
        description: escapeForTracker(input.description),
        ...(input.title === undefined ? {} : { title: input.title }),
      },
      UpdateData,
      id,
    );
    if (!res.ok) return res;
    const { success, issue } = res.value.issueUpdate;
    return success && issue !== null
      ? ok({ ...this.#card(issue), description: unescapeFromTracker(issue.description ?? "") })
      : err({ kind: "request-failed", detail: "Linear did not update the card" });
  }

  async #milestonePage(
    id: LinearId,
    after: string | null,
  ): Promise<Result<MilestonePage, TrackerError>> {
    const res = await this.#request(
      `query DevdMilestones($id: String!, $after: String) {
        issue(id: $id) { id project { projectMilestones(first: ${MILESTONE_PAGE}, after: $after) {
          nodes { id name } pageInfo { hasNextPage endCursor }
        } } }
      }`,
      { id, after },
      MilestonesData,
      id,
    );
    if (!res.ok) return res;
    const issue = res.value.issue;
    if (issue === null) return err({ kind: "not-found", id });
    return issue.project === null
      ? err({ kind: "request-failed", detail: `${id} has no project, so no milestone` })
      : ok(issue.project.projectMilestones);
  }

  /** Every milestone of the card's project, read through all pages. */
  async #milestones(id: LinearId): Promise<Result<z.infer<typeof Milestone>[], TrackerError>> {
    const all: z.infer<typeof Milestone>[] = [];
    let after: string | null = null;
    for (;;) {
      const page = await this.#milestonePage(id, after);
      if (!page.ok) return page;
      all.push(...page.value.nodes);
      const { hasNextPage, endCursor } = page.value.pageInfo;
      if (!hasNextPage) return ok(all);
      if (endCursor == null) {
        return err({ kind: "bad-response", detail: "milestone page has no end cursor" });
      }
      after = endCursor;
    }
  }

  /**
   * The id of the one milestone of the card's project named `name`. For a clear (`name`
   * null) it reads the first page only, to check that the card has a project.
   */
  async #milestoneId(
    id: LinearId,
    name: string | null,
  ): Promise<Result<string | null, TrackerError>> {
    if (name === null) {
      const first = await this.#milestonePage(id, null);
      return first.ok ? ok(null) : first;
    }
    const all = await this.#milestones(id);
    if (!all.ok) return all;
    const matches = all.value.filter((m) => m.name === name);
    const [only] = matches;
    if (only === undefined) {
      return err({
        kind: "bad-response",
        detail: unknownMilestoneDetail(
          name,
          all.value.map((m) => m.name),
        ),
      });
    }
    return matches.length > 1
      ? err({
          kind: "bad-response",
          detail: `milestone name "${name}" is ambiguous: ${matches.length} milestones have it`,
        })
      : ok(only.id);
  }

  /**
   * Looks the name up in every page of the card's own project's milestones, then updates
   * the card. Nothing is sent to issueUpdate unless exactly one milestone has that name.
   */
  async setMilestone(
    id: LinearId,
    name: string | null,
    fallbackProject?: string,
  ): Promise<Result<TrackerCard, TrackerError>> {
    return this.#setMilestone(id, name, fallbackProject);
  }

  async #setMilestone(
    id: LinearId,
    name: string | null,
    fallbackProject?: string,
  ): Promise<Result<TrackerCard, TrackerError>> {
    let projectId: string | null = null;
    let found: Result<string | null, TrackerError>;
    const current = fallbackProject === undefined ? null : await this.card(id);
    if (current !== null && !current.ok) return current;
    if (fallbackProject !== undefined && current?.value.project === null) {
      const target = await this.#projectTarget(fallbackProject, name);
      if (!target.ok) return target;
      projectId = target.value.projectId;
      found = ok(target.value.milestoneId);
    } else {
      found = await this.#milestoneId(id, name);
    }
    if (!found.ok) return found;
    const milestoneId = found.value;
    const res = await this.#request(
      `mutation DevdMilestone($id: String!, $milestone: String${projectId === null ? "" : ", $project: String"}) {
        issueUpdate(id: $id, input: { ${projectId === null ? "" : "projectId: $project, "}projectMilestoneId: $milestone }) { success issue { ${ISSUE_FIELDS} } }
      }`,
      projectId === null
        ? { id, milestone: milestoneId }
        : { id, milestone: milestoneId, project: projectId },
      MoveData,
      id,
    );
    if (!res.ok) return res;
    const { success, issue } = res.value.issueUpdate;
    return success && issue !== null
      ? ok(this.#card(issue))
      : err({ kind: "request-failed", detail: "Linear did not set the milestone" });
  }

  /** Every milestone of a project, from its first page on through the rest. */
  async #projectMilestones(
    projectId: string,
    first: z.infer<typeof MilestonePages>,
  ): Promise<Result<z.infer<typeof Milestone>[], TrackerError>> {
    const all = [...first.nodes];
    let page = first.pageInfo;
    while (page.hasNextPage) {
      if (page.endCursor == null) {
        return err({ kind: "bad-response", detail: "milestone page has no end cursor" });
      }
      const more = await this.#request(
        `query DevdProjectMilestones($id: String!, $after: String) {
          project(id: $id) { projectMilestones(first: ${MILESTONE_PAGE}, after: $after) {
            nodes { id name } pageInfo { hasNextPage endCursor }
          } }
        }`,
        { id: projectId, after: page.endCursor },
        MoreProjectMilestones,
      );
      if (!more.ok) return more;
      const next = more.value.project?.projectMilestones;
      if (next === undefined) {
        return err({ kind: "request-failed", detail: `project ${projectId} disappeared` });
      }
      all.push(...next.nodes);
      page = next.pageInfo;
    }
    return ok(all);
  }

  /** The team's project named `project`, and the id of its milestone named `milestone` (if given). */
  async #projectTarget(
    project: string,
    milestone: string | null | undefined,
    team: string = this.#team,
  ): Promise<Result<{ projectId: string; milestoneId: string | null }, TrackerError>> {
    const res = await this.#request(
      `query DevdProject($name: String!, $team: String!) {
        projects(first: 2, filter: { name: { eq: $name }, accessibleTeams: { some: { key: { eq: $team } } } }) {
          nodes { id name projectMilestones(first: ${MILESTONE_PAGE}) { nodes { id name } pageInfo { hasNextPage endCursor } } }
        }
      }`,
      { name: project, team },
      ProjectData,
    );
    if (!res.ok) return res;
    const [found, other] = res.value.projects.nodes;
    if (found === undefined) {
      return err({
        kind: "request-failed",
        detail: `no project named "${project}" in team ${team}`,
      });
    }
    if (other !== undefined) {
      return err({ kind: "request-failed", detail: `project name "${project}" is ambiguous` });
    }
    if (milestone === null || milestone === undefined) {
      return ok({ projectId: found.id, milestoneId: null });
    }
    const milestones = await this.#projectMilestones(found.id, found.projectMilestones);
    if (!milestones.ok) return milestones;
    const all = milestones.value;
    const matches = all.filter((m) => m.name === milestone);
    const [only] = matches;
    if (only === undefined || matches.length > 1) {
      const names = all.map((m) => m.name).join(", ") || "none";
      return err({
        kind: "bad-response",
        detail: `${only === undefined ? "no milestone named" : "ambiguous milestone"} "${milestone}" in project "${project}"; available: ${names}`,
      });
    }
    return ok({ projectId: found.id, milestoneId: only.id });
  }

  /** The team's id and states, and the label named `labelName` when one is wanted. */
  async #createTarget(teamKey: string, labelName: string | null) {
    if (!this.#teams.includes(teamKey)) {
      return err({
        kind: "request-failed",
        detail: `team ${teamKey} is not one of the listed teams: ${this.#teams.join(", ")}`,
      } satisfies TrackerError);
    }
    return labelName === null
      ? this.#request(
          `query DevdCreateTarget($team: String!) {
        teams(first: 1, filter: { key: { eq: $team } }) { nodes { id states(first: 100) { nodes { id name type } } } }
      }`,
          { team: teamKey },
          CreateTargetData,
        )
      : this.#request(
          `query DevdCreateTarget($team: String!, $label: String!) {
        teams(first: 1, filter: { key: { eq: $team } }) { nodes { id states(first: 100) { nodes { id name type } } } }
        issueLabels(first: 50, filter: { name: { eqIgnoreCase: $label } }) { nodes { id name team { key } } }
      }`,
          { team: teamKey, label: labelName },
          CreateTargetData,
        );
  }

  /**
   * issueCreate takes the team's UUID and a state id, not the team key, so one query reads
   * both. A team without a backlog state gets no mutation.
   */
  async createCard(input: {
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
    const teamKey = input.team ?? this.#team;
    const labelName = input.kind === undefined ? null : input.kind === "bug" ? "Bug" : "Feature";
    const target = await this.#createTarget(teamKey, labelName);
    if (!target.ok) return target;
    const team = target.value.teams.nodes[0];
    if (team === undefined) {
      return err({ kind: "request-failed", detail: `no team with key ${teamKey}` });
    }
    const type = createStateType(input.state);
    const backlog = team.states.nodes.find((s) => s.type === type);
    if (backlog === undefined) {
      return err({
        kind: "request-failed",
        detail: `team ${teamKey} has no state of type ${type}`,
      });
    }
    const label =
      labelName === null ? null : pickLabel(target.value.issueLabels, labelName, teamKey);
    if (label !== null && !label.ok) return label;
    const labelId = label === null ? null : label.value;
    const project = await this.#projectTarget(input.project, input.milestone, teamKey);
    if (!project.ok) return project;
    const extra = createExtras(labelId, input.priority, input.parent);
    const res = await this.#request(
      `mutation DevdCreate($team: String!, $state: String!, $title: String!, $description: String!, $project: String!, $milestone: String${extra.declared}) {
        issueCreate(input: { teamId: $team, stateId: $state, title: $title, description: $description, projectId: $project, projectMilestoneId: $milestone${extra.bound} }) { success issue { ${ISSUE_FIELDS} } }
      }`,
      {
        team: team.id,
        state: backlog.id,
        title: input.title,
        description: escapeForTracker(input.description),
        project: project.value.projectId,
        milestone: project.value.milestoneId,
        ...extra.variables,
      },
      CreateData,
    );
    if (!res.ok) return res;
    const { success, issue } = res.value.issueCreate;
    if (!success || issue === null) {
      return err({ kind: "request-failed", detail: "Linear did not create the card" });
    }
    return ok(this.#card(issue));
  }
}

/** The label to file a card under: the team's own, else a workspace label; an error if neither. */
function pickLabel(
  found: z.output<typeof CreateTargetData>["issueLabels"],
  name: string,
  team: string,
): Result<string, TrackerError> {
  const named = (found?.nodes ?? []).filter((l) => l.name.toLowerCase() === name.toLowerCase());
  const label =
    named.find((l) => l.team?.key === team) ??
    named.find((l) => l.team === null || l.team === undefined);
  return label === undefined
    ? err({
        kind: "request-failed",
        detail: `no label named ${name} in team ${team} or the workspace`,
      })
    : ok(label.id);
}

/** What a label and a priority add to the issueCreate mutation: declarations, bindings, variables. */
function createExtras(
  labelId: string | null,
  priority: PriorityLevel | undefined,
  parent: string | undefined,
) {
  const declared: string[] = [];
  const bound: string[] = [];
  const variables: Record<string, unknown> = {};
  if (labelId !== null) {
    declared.push(", $labelIds: [String!]");
    bound.push(", labelIds: $labelIds");
    variables.labelIds = [labelId];
  }
  if (priority !== undefined) {
    declared.push(", $priority: Int");
    bound.push(", priority: $priority");
    variables.priority = PRIORITY_LEVELS.indexOf(priority);
  }
  if (parent !== undefined) {
    declared.push(", $parentId: String");
    bound.push(", parentId: $parentId");
    variables.parentId = parent;
  }
  return { declared: declared.join(""), bound: bound.join(""), variables };
}

/** For tests: the adapter over any `send`. It checks no scope; `scopeTracker` does. */
export function createLinearTracker(
  connection: Connection,
  send: Send,
  logger?: Logger,
  clock?: Clock,
): Tracker {
  if (connection.kind !== "linear") throw new Error("a Linear tracker needs a linear connection");
  return new LinearTracker(connection, send, logger, clock);
}

const credentialOption = (kind: "app" | "api-key", key: string) =>
  kind === "app" ? { accessToken: key } : { apiKey: key };
const apiUrlOption = () => {
  const apiUrl = graphqlUrlOverride();
  return apiUrl === undefined ? {} : { apiUrl };
};

/** The Linear factory; each request it sends writes a `tracker_call` record to `logger`. */
export const linearTrackerLogging =
  (logger?: Logger, clock: Clock = systemClock, rawSend?: RawSend): TrackerFactory =>
  (name, connection, given, origin) => {
    const credential = asCredential(given);
    let apiKey = credential.apiKey;
    let from = origin?.from ?? undefined;
    let lastKind: "app" | "api-key" = "api-key";
    if (connection.kind !== "linear") {
      throw new Error(`the Linear factory cannot open a connection of kind ${connection.kind}`);
    }
    const isAuth = (e: unknown): boolean => /Authentication required/i.test(String(e));
    return new LinearTracker(
      connection,
      async (query, variables) => {
        const served = credential.ready(clock) ?? (await credential.current(clock));
        if (served.tokenFailure !== undefined) warnTokenFailure(served.tokenFailure.status);
        const sent = served.kind === "app" ? served.secret : apiKey;
        lastKind = served.kind;
        const first = await attempt(sent, served.kind, query, variables);
        if (!first.refused) return first.value;
        return served.kind === "app"
          ? sendAfterRefusedToken(query, variables)
          : sendAfterRefusedKey(query, variables, sent, first.error);
      },
      logger,
      clock,
      () => from,
      () => lastKind,
    );

    /** Runs one request; an "Authentication required" answer is returned, any other error thrown. */
    async function attempt(
      secret: string,
      kind: "app" | "api-key",
      query: string,
      variables: Record<string, unknown>,
    ): Promise<{ refused: false; value: unknown } | { refused: true; error: unknown }> {
      try {
        return { refused: false, value: await requestWith(secret, kind, query, variables) };
      } catch (e) {
        if (isAuth(e)) return { refused: true, error: e };
        throw e;
      }
    }

    /** A token the server refused: a new one once, then the API key for this call. */
    async function sendAfterRefusedToken(
      query: string,
      variables: Record<string, unknown>,
    ): Promise<unknown> {
      const next = await credential.refresh(clock);
      if (next?.tokenFailure !== undefined) warnTokenFailure(next.tokenFailure.status);
      if (next?.kind === "app") {
        const second = await attempt(next.secret, "app", query, variables);
        if (!second.refused) return second.value;
      }
      lastKind = "api-key";
      return requestWith(apiKey, "api-key", query, variables);
    }

    /** A key that was replaced while the session ran: read it again, retry once. */
    async function sendAfterRefusedKey(
      query: string,
      variables: Record<string, unknown>,
      sent: string,
      error: unknown,
    ): Promise<unknown> {
      const fresh = origin?.reread?.();
      if (fresh === null || fresh === undefined || fresh === "" || fresh === sent) throw error;
      apiKey = fresh;
      from = "poll";
      return requestWith(fresh, "api-key", query, variables);
    }

    /** One warning per failed token request: the connection and the HTTP status only. */
    function warnTokenFailure(status: number | null): void {
      try {
        logger?.log({
          kind: "message",
          level: "warn",
          text: `tracker_auth: connection ${name}: the app token request failed (${
            status === null ? "no HTTP status" : `HTTP ${status}`
          }); using the API key`,
        });
      } catch {
        // The record is best effort.
      }
    }

    async function requestWith(
      key: string,
      kind: "app" | "api-key",
      query: string,
      variables: Record<string, unknown>,
    ): Promise<unknown> {
      const parent = currentCallScope();
      const result = await settleWithin(clock, 30_000, (signal) =>
        inCallScope(
          {
            ...parent,
            signal: parent === undefined ? signal : AbortSignal.any([parent.signal, signal]),
            label: parent?.label ?? "linear-request",
            limitMs: Math.min(parent?.limitMs ?? 30_000, 30_000),
          },
          async () => {
            if (rawSend !== undefined) return rawSend(key, query, variables);
            const client = new LinearClient({
              ...credentialOption(kind, key),
              ...apiUrlOption(),
              signal: currentCallScope()?.signal ?? null,
            });
            return (await client.client.rawRequest(query, variables)).data;
          },
        ),
      );
      if (!result.done) throw new Error("Linear request timed out after 30000 ms");
      return result.value;
    }
  };

/** For tests: replaces the SDK request, so a test controls the transport. */
export type RawSend = (
  apiKey: string,
  query: string,
  variables: Record<string, unknown>,
) => Promise<unknown>;

export const linearTracker: TrackerFactory = linearTrackerLogging();
