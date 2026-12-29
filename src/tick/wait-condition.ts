import { hostname } from "node:os";
import { CardId, trackerIdSafe } from "../core/ids.ts";
import { needCause } from "../core/owner-need.ts";
import type { BlockerRow, Store } from "../core/store.ts";
import { closedForDevd } from "../flow/accept.ts";
import { newestRequest, resultOf } from "../pmv/rehearsal.ts";
import { describeCardError, readCard } from "../trackers/cards.ts";
import { processAlive } from "../verify/marker.ts";
import { TickDeferred } from "./calls.ts";
import { connectionOf } from "./finish.ts";
import type { WaitStop } from "./open-wait.ts";
import type { TickCtx } from "./pass.ts";
import { deployShown } from "./verify-landed.ts";

/**
 * What a read of a stop's condition found. `satisfied` names its `source` (a condition kind, or
 * `deadline`), when it began to hold (`since`, null for a read of the tracker or the environment,
 * which have no event) and the `evidence` that proves it. `unreadable` is not the same as
 * `unsatisfied`: the condition could not be read at all.
 */
export type Reading =
  | {
      readonly state: "satisfied";
      readonly source: string;
      readonly since: number | null;
      readonly evidence: string;
    }
  | { readonly state: "unsatisfied" }
  | { readonly state: "unreadable"; readonly why: string };

const unsatisfied: Reading = { state: "unsatisfied" };

const satisfiedBy = (source: string, since: number | null, evidence: string): Reading => ({
  state: "satisfied",
  source,
  since,
  evidence,
});

/** The deadline of the stop, when it has passed. */
function deadline(now: number, stop: WaitStop): Reading | null {
  return stop.until !== null && now >= stop.until
    ? satisfiedBy("deadline", stop.until, `deadline ${stop.until}`)
    : null;
}

/** The reading of a `command:<name>` condition: its end event, its run in flight, or a run that is gone. */
function readCommand(store: Store, stop: WaitStop, command: string): Reading {
  // Newer than the declaration of the wait, so a command that ends before the stop counts.
  const from = stop.started ?? stop.at;
  const match = { card: stop.card, command };
  const ended = [
    store.eventWhere("command.ok", match, "newest"),
    store.eventWhere("command.failed", match, "newest"),
  ]
    .filter((e) => e !== null && e.at >= from)
    .sort((a, b) => (a?.id ?? 0) - (b?.id ?? 0))
    .at(-1);
  if (ended != null) return satisfiedBy("command", ended.at, `${ended.kind} event ${ended.id}`);
  if (store.commandInFlight(CardId.parse(stop.card), command)) return unsatisfied;
  // A run on this host whose process is gone, with no result stored, will never end.
  const started = store.eventWhere("command.started", match, "newest");
  const pid = started?.data.pid;
  if (
    started !== null &&
    typeof pid === "number" &&
    started.data.host === hostname() &&
    !processAlive(pid)
  )
    return satisfiedBy(
      "command-gone",
      started.at,
      `command.started event ${started.id}: pid ${pid} is gone`,
    );
  return {
    state: "unreadable",
    why: `no ${command} run is in flight for ${stop.card} and none ended`,
  };
}

/** The blocker of a need that an answer closed (closing kind `em-answer`), or null. */
export function answeredNeedBlocker(store: Store, need: string, card: string): BlockerRow | null {
  const cause = needCause(Number(need));
  return (
    store
      .listBlockers({ card, all: true })
      .find((b) => b.cause === cause && b.state === "closed" && b.closing_kind === "em-answer") ??
    null
  );
}

/** The reading of a `need:<id>` condition: its met event, or the answer that closed its blocker. */
function readNeed(store: Store, card: string, need: string): Reading {
  const met = store.eventsOfKind("owner_need.met").find((e) => String(e.data.need) === need);
  if (met !== undefined) return satisfiedBy("need", met.at, `owner_need.met event ${met.id}`);
  // An answer to the blocker of the need ends the wait too: the check of the need is not run again.
  const answered = answeredNeedBlocker(store, need, card);
  return answered === null
    ? unsatisfied
    : satisfiedBy(
        "need",
        answered.closed_at,
        `blocker ${answered.id} of need ${need} closed as em-answer`,
      );
}

/**
 * The part of a read that needs no call out: the deadline and the conditions that the store
 * answers. Null for a condition that needs the tracker or the environment.
 */
export function readLocal(store: Store, now: number, stop: WaitStop): Reading | null {
  const late = deadline(now, stop);
  if (late !== null) return late;
  const { condition } = stop;
  if (condition === null) return { state: "unreadable", why: "the stop has no typed condition" };
  switch (condition.kind) {
    case "command":
      return readCommand(store, stop, condition.ref);
    case "reply": {
      const reply = store.firstReplyTo(Number(condition.ref));
      return reply === null
        ? unsatisfied
        : satisfiedBy("reply", reply.at, `reply message ${reply.id}`);
    }
    case "need":
      return readNeed(store, stop.card, condition.ref);
    case "rehearsal": {
      const request = newestRequest(store, condition.ref);
      const result = request === null ? null : resultOf(store, condition.ref, request.id);
      return request === null || result === null
        ? unsatisfied
        : satisfiedBy("rehearsal", null, `rehearsal result of request ${request.id}`);
    }
    case "time": {
      const at = Number(condition.ref) * 1000;
      return now >= at ? satisfiedBy("time", at, `time ${condition.ref} has passed`) : unsatisfied;
    }
    default:
      return null;
  }
}

/** The dependency card: Done in the store, or closed in the tracker. */
async function readDependency(ctx: TickCtx, project: string, card: string): Promise<Reading> {
  if (ctx.store.hasCardDone(card))
    return satisfiedBy("dependency", null, `card.done event of ${card}`);
  const open = connectionOf(ctx, project);
  const id = trackerIdSafe(card);
  if (open === null || !id.success)
    return { state: "unreadable", why: `no tracker connection for ${project}` };
  const read = await readCard(open, id.data);
  if (!read.ok) return { state: "unreadable", why: describeCardError(read.error) };
  return closedForDevd(ctx.store, open, card, read.value.state)
    ? satisfiedBy("dependency", null, `tracker shows ${card} ${read.value.state}`)
    : unsatisfied;
}

/** The environment of the project named by `<env>` shows the commit. */
async function readDeploy(ctx: TickCtx, ref: string): Promise<Reading> {
  const at = ref.lastIndexOf("@");
  const env = ref.slice(0, at);
  const commit = ref.slice(at + 1);
  const repo = ctx.config.projects?.[env]?.repo;
  if (repo === undefined) return { state: "unreadable", why: `no project ${env} in the config` };
  const read = await deployShown(ctx, repo, commit);
  if (read.shown === "unknown")
    return { state: "unreadable", why: read.why ?? `${env} version cannot be read` };
  return read.shown === "yes"
    ? satisfiedBy("deploy", null, `${env} /version shows ${commit}`)
    : unsatisfied;
}

/**
 * Reads the condition of one stop now: the deadline first, then the typed condition. A failed read
 * is `unreadable` with its reason. A pass budget that ended is not a read: its deferral goes up.
 */
export async function readStop(ctx: TickCtx, project: string, stop: WaitStop): Promise<Reading> {
  try {
    const local = readLocal(ctx.store, ctx.life.clock.now(), stop);
    if (local !== null || stop.condition === null) return local ?? unsatisfied;
    if (stop.condition.kind === "dependency")
      return await readDependency(ctx, stop.project ?? project, stop.condition.ref);
    return await readDeploy(ctx, stop.condition.ref);
  } catch (e) {
    if (e instanceof TickDeferred) throw e;
    return { state: "unreadable", why: e instanceof Error ? e.message : String(e) };
  }
}
