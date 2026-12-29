import { projectNamespace } from "../core/card-namespaces.ts";
import type { Config } from "../core/config.ts";
import {
  canonicalResource,
  gapMerges,
  judgeCauses,
  type Merges,
  projectOfCard,
  type StoredCause,
} from "../core/gap.ts";
import { isUnresolvedKey, parseCardKey, trackerId, trackerIdSafe } from "../core/ids.ts";
import type { PmvVerdictRow, Store } from "../core/store.ts";
import {
  cardProject,
  describeCardError,
  newCardTarget,
  type OpenConnection,
  rememberRead,
  teamAndParent,
} from "../trackers/cards.ts";
import type { TrackerError } from "../trackers/tracker.ts";
import { openFindingBlocker } from "./blocker.ts";
import { connectionOf } from "./finish.ts";
import { recordError, type TickCtx } from "./pass.ts";

/**
 * The tick step that makes what a "cannot judge" verdict waits for. A verdict whose criteria
 * cannot run because a test environment is missing gets one build card for that resource (one per
 * project and resource, across all cards), linked as a blocker of every card that waits for it.
 * When the build card is Done, each such card's verification is reopened once. Nothing else
 * reopens a "cannot judge" card by itself: no timer, no age and no count.
 */

const KIND = "test-environment";
const TITLE = "Build the test environment ";
const MARKER = "Capability key: ";

const CARD = "capability.card";
const SENDING = "capability.sending";
const CREATED = "capability.created";
const RELEASED = "capability.released";
const UNKNOWN = "capability.unknown";
const LINKED = "capability.linked";
const REOPENED = "capability.reopened";

/** What a verdict waits for: its test-environment causes, and whether devd may reopen it alone. */
type Verdict = {
  readonly card: string;
  readonly commit: string;
  readonly at: number;
  readonly causes: readonly (StoredCause & { readonly project: string })[];
  /** True when every "cannot judge" criterion has a stored test-environment cause. */
  readonly eligible: boolean;
};

/** The number of "cannot judge" criteria in the JSON of a verdict. */
function cannotJudgeCount(criteria: string): number {
  try {
    const list: unknown = JSON.parse(criteria);
    return Array.isArray(list)
      ? list.filter((c: { verdict?: unknown }) => c?.verdict === "CANNOT_JUDGE").length
      : 0;
  } catch {
    return 0;
  }
}

/** The verdicts that wait for a test environment: newest of their card, not reopened since. */
function waitingVerdicts(store: Store): Verdict[] {
  const out: Verdict[] = [];
  for (const v of store.newestPmvVerdicts()) {
    if (v.verdict !== "CANNOT_JUDGE") continue;
    if (store.cardEventsOfKind(v.card_id, "verify.reopened").some((e) => e.at >= v.at)) continue;
    out.push(verdictOf(store, v));
  }
  return out.filter((v) => v.causes.length > 0);
}

function verdictOf(store: Store, v: PmvVerdictRow): Verdict {
  const all = judgeCauses(v.criteria);
  const causes = all.flatMap((c) => {
    const project = c.project ?? projectOfCard(store, v.card_id);
    return c.kind === KIND && project !== "" ? [{ ...c, project }] : [];
  });
  return {
    card: v.card_id,
    commit: v.commit_sha,
    at: v.at,
    causes,
    eligible: all.length === cannotJudgeCount(v.criteria) && causes.length === all.length,
  };
}

/** The key of a build card: project and canonical resource. */
type Key = { readonly project: string; readonly resource: string };
const keyText = (k: Key): string => `${k.project}\n${k.resource}`;

const keyOf = (merges: Merges, project: string, resource: string): Key => ({
  project,
  resource: canonicalResource(merges, project, KIND, resource),
});

/** The claim of a key, folded from its events: the newest one decides the state. */
type Claim =
  | { readonly state: "none" }
  | { readonly state: "claimed" | "sending" | "unknown" }
  | { readonly state: "created"; readonly card: string };

/**
 * The tracker id that a stored build card names. A key of the `unresolved` namespace names the id
 * after its `_`, when the project has a tracker connection that holds the claim; with none it
 * stays as stored, and the link step holds it by name.
 */
function resolvedCard(config: Config, project: string, card: string): string {
  if (!isUnresolvedKey(card)) return card;
  const connection = config.projects?.[project]?.connection;
  if (connection === undefined || config.connections?.[connection] === undefined) return card;
  const id = parseCardKey(card)?.id ?? "";
  return trackerIdSafe(id).success ? id : card;
}

function claimOf(store: Store, config: Config, merges: Merges, key: Key): Claim {
  const mine = (e: { data: Record<string, unknown> }): boolean =>
    e.data.project === key.project &&
    typeof e.data.resource === "string" &&
    canonicalResource(merges, key.project, KIND, e.data.resource) === key.resource;
  let claim: Claim = { state: "none" };
  for (const e of store.eventsOfKind(CARD, SENDING, CREATED, RELEASED, UNKNOWN)) {
    if (!mine(e)) continue;
    if (e.kind === CARD || e.kind === RELEASED) claim = { state: "claimed" };
    else if (e.kind === SENDING) claim = { state: "sending" };
    else if (e.kind === UNKNOWN) claim = { state: "unknown" };
    else if (typeof e.data.card === "string")
      claim = { state: "created", card: resolvedCard(config, key.project, e.data.card) };
  }
  return claim;
}

/** The card's own stage as the capability rule reads it: done, canceled or open. */
function cardState(
  ctx: Pick<TickCtx, "store" | "config">,
  project: string,
  card: string,
): "done" | "canceled" | "open" {
  // A bare id is read in the workspace of the project's connection, not in another one.
  const ns = projectNamespace(ctx.config, project);
  const own =
    ns !== undefined && trackerIdSafe(card).success && !card.includes("_") ? `${ns}_${card}` : card;
  const stage = ctx.store.cardStage(own);
  return stage === "done" || stage === "canceled" ? stage : "open";
}

/** The sends in this process: a `sending` claim that is not here belongs to a send that is gone. */
const inFlight = new WeakMap<Store, Set<string>>();
const flying = (store: Store): Set<string> => {
  const held = inFlight.get(store) ?? new Set<string>();
  inFlight.set(store, held);
  return held;
};

/** Stores the claim of a key once. */
function claim(store: Store, config: Config, merges: Merges, key: Key): void {
  store.atomicallyNow(() => {
    if (claimOf(store, config, merges, key).state === "none")
      store.appendEvent(CARD, { project: key.project, resource: key.resource });
  });
}

/** Moves a key from `claimed` to `sending` in one transaction; true for the one winner. */
function toSending(store: Store, config: Config, merges: Merges, key: Key): boolean {
  return store.atomicallyNow(() => {
    if (claimOf(store, config, merges, key).state !== "claimed") return false;
    store.appendEvent(SENDING, { project: key.project, resource: key.resource });
    return true;
  });
}

/** The marker line of a key: the last line of the card body. */
const markerOf = (key: Key): string => `${MARKER}${key.project}/${key.resource}`;

/** The key named by the last line of a card body, or null. */
function keyFromBody(body: string): { project: string; resource: string } | null {
  const last = body.trimEnd().split("\n").at(-1) ?? "";
  if (!last.startsWith(MARKER)) return null;
  const name = last.slice(MARKER.length);
  const slash = name.lastIndexOf("/");
  return slash <= 0 ? null : { project: name.slice(0, slash), resource: name.slice(slash + 1) };
}

/** True unless the tracker guarantees that the failed create made no card. */
function mayHaveLanded(error: TrackerError): boolean {
  return !("noCard" in error && error.noCard === true);
}

type Searched =
  | { readonly ok: true; readonly card: string | null }
  | { readonly ok: false; readonly why: string };

/** When the key was first claimed: a card made for it is newer than this. */
function claimedAt(store: Store, merges: Merges, key: Key): number {
  const first = store
    .eventsOfKind(CARD)
    .find(
      (e) =>
        e.data.project === key.project &&
        typeof e.data.resource === "string" &&
        canonicalResource(merges, key.project, KIND, e.data.resource) === key.resource,
    );
  return first?.at ?? 0;
}

/**
 * The build card of the key that the project's tracker holds, found by its last body line. A
 * create that devd made came after the claim, so only cards made since then are read one by one:
 * a renamed card is still found, and the read does not grow with the project's history.
 */
async function search(
  open: OpenConnection,
  trackerProject: string,
  merges: Merges,
  key: Key,
  since: number,
): Promise<Searched> {
  const projects = await open.tracker.projects();
  if (!projects.ok) return { ok: false, why: `projects read failed: ${projects.error.kind}` };
  const found = projects.value.find((p) => p.id === trackerProject || p.name === trackerProject);
  if (found === undefined) return { ok: false, why: `no tracker project ${trackerProject}` };
  const cards = await open.tracker.cardsOfProject(found.id);
  if (!cards.ok) return { ok: false, why: `cards read failed: ${cards.error.kind}` };
  for (const c of cards.value) {
    if (c.createdAt !== 0 && c.createdAt < since) continue;
    const detail = await open.tracker.card(trackerId(c.id));
    if (!detail.ok) return { ok: false, why: `card ${c.id} read failed: ${detail.error.kind}` };
    const named = keyFromBody(detail.value.description);
    if (
      named !== null &&
      named.project === key.project &&
      canonicalResource(merges, key.project, KIND, named.resource) === key.resource
    )
      return { ok: true, card: c.id };
  }
  return { ok: true, card: null };
}

const sameKey = (merges: Merges, key: Key, c: { project: string; resource: string }): boolean =>
  c.project === key.project &&
  canonicalResource(merges, c.project, KIND, c.resource) === key.resource;

/** The body of a build card. */
function bodyOf(key: Key, merges: Merges, waiting: readonly Verdict[]): string {
  const lines: string[] = [];
  for (const v of waiting)
    for (const c of v.causes)
      if (sameKey(merges, key, c))
        lines.push(`- ${v.card}, criterion ${c.n ?? "?"}: ${c.evidence ?? "no evidence"}`);
  return [
    `Build the test environment ${key.resource} for the project ${key.project}.`,
    "",
    `Resource: ${key.resource}`,
    `Project: ${key.project}`,
    `Waiting cards: ${waiting.map((v) => v.card).join(", ")}`,
    "",
    "The verifier could not judge these criteria because the environment is missing. Its evidence:",
    ...lines,
    "",
    "This card ends when a verifier can run the criterion.",
    "",
    markerOf(key),
  ].join("\n");
}

/** One record to the project's TL: a build card whose creation may have landed. */
function tellUnknown(ctx: TickCtx, key: Key, waiting: readonly Verdict[]): void {
  const first = waiting[0];
  if (first === undefined) return;
  openFindingBlocker(ctx.store, key.project, {
    card: first.card,
    cause: "build card creation unknown",
    detail: `The tracker did not answer when devd filed the build card for the test environment ${key.resource}; the card may exist. devd now only searches the project for a card whose last line is "${markerOf(key)}" and files none. Look in the tracker: if it is there devd adopts it, if not file it by hand with that last line.`,
  });
}

/** Files or adopts the build card of one key. */
async function fileCard(
  ctx: TickCtx,
  key: Key,
  merges: Merges,
  waiting: readonly Verdict[],
): Promise<void> {
  const { store } = ctx;
  const held = flying(store);
  if (held.has(keyText(key))) return;
  let state = claimOf(store, ctx.config, merges, key).state;
  if (state === "sending") {
    // A `sending` that no call of this process holds is a send that crashed or timed out.
    store.appendEvent(UNKNOWN, { project: key.project, resource: key.resource });
    tellUnknown(ctx, key, waiting);
    state = "unknown";
  }
  if (state !== "claimed" && state !== "unknown") return;
  const open = connectionOf(ctx, key.project);
  if (open === null) return;
  const trackerProject = cardProject(open, open.project, key.project);
  const found = await search(open, trackerProject, merges, key, claimedAt(store, merges, key));
  if (!found.ok) {
    recordError(
      ctx,
      key.project,
      null,
      "card",
      `build card search for ${key.resource}: ${found.why}`,
    );
    return;
  }
  if (found.card !== null) {
    store.appendEvent(CREATED, { project: key.project, resource: key.resource, card: found.card });
    return;
  }
  if (state === "unknown") return;
  const target = await newCardTarget(open, trackerProject);
  if (!target.ok) {
    recordError(ctx, key.project, null, "card", describeCardError(target.error));
    return;
  }
  if (!toSending(store, ctx.config, merges, key)) return;
  held.add(keyText(key));
  try {
    const made = await open.tracker.createCard({
      title: `${TITLE}${key.resource}`,
      description: bodyOf(key, merges, waiting),
      project: trackerProject,
      milestone: null,
      kind: "feature",
      priority: "high",
      ...teamAndParent(target.value),
    });
    if (made.ok) {
      store.appendEvent(CREATED, {
        project: key.project,
        resource: key.resource,
        card: made.value.id,
      });
    } else if (mayHaveLanded(made.error)) {
      store.appendEvent(UNKNOWN, { project: key.project, resource: key.resource });
      tellUnknown(ctx, key, waiting);
    } else {
      store.appendEvent(RELEASED, { project: key.project, resource: key.resource });
    }
  } catch {
    store.appendEvent(UNKNOWN, { project: key.project, resource: key.resource });
    tellUnknown(ctx, key, waiting);
  } finally {
    held.delete(keyText(key));
  }
}

/**
 * Reads the build card from the tracker and stores what the read showed: a card that left
 * the open read is not refreshed by anything else. A failed read leaves the cached row as it is.
 */
async function refresh(open: OpenConnection, ctx: TickCtx, capability: string): Promise<void> {
  const id = trackerIdSafe(capability);
  if (!id.success) return;
  const read = await open.tracker.card(id.data);
  if (!read.ok) return;
  rememberRead({ store: ctx.store, clock: ctx.life.clock }, open, read.value);
}

const linkedPair = (store: Store, card: string, capability: string): boolean =>
  store.eventsOfKind(LINKED).some((e) => e.data.card === card && e.data.capability === capability);

const UNRESOLVED_REASON = "build-card-id-unresolved";
export const UNRESOLVED_BLOCKER = "build card id cannot resolve: file it again";

/**
 * A build card id that is no tracker id is held by name: one `tick.capability-held` for the
 * capability and reason, and one blocker on each waiting card. A repeat pass writes nothing more.
 */
function holdUnresolved(
  ctx: TickCtx,
  key: Key,
  capability: string,
  waiting: readonly Verdict[],
): void {
  const { store } = ctx;
  const cards = waiting.map((v) => v.card);
  for (const card of cards)
    openFindingBlocker(store, key.project, {
      card,
      cause: "build card id cannot resolve",
      detail: `${UNRESOLVED_BLOCKER}. The build card ${capability} of the test environment ${key.resource} is not an id that the tracker knows, so devd cannot link it or see it Done. File the build card again with the last line "${markerOf(key)}".`,
    });
  store.atomicallyNow(() => {
    if (store.eventExists("tick.capability-held", { capability, reason: UNRESOLVED_REASON }))
      return;
    store.appendEvent("tick.capability-held", {
      capability,
      project: key.project,
      cards,
      reason: UNRESOLVED_REASON,
    });
  });
}

/** Links the build card as a blocker of each waiting card that is not linked yet. */
async function link(
  ctx: TickCtx,
  key: Key,
  capability: string,
  waiting: readonly Verdict[],
): Promise<void> {
  if (!trackerIdSafe(capability).success) return holdUnresolved(ctx, key, capability, waiting);
  const open = connectionOf(ctx, key.project);
  if (open === null) return;
  if (cardState(ctx, key.project, capability) === "open") await refresh(open, ctx, capability);
  for (const v of waiting) {
    if (linkedPair(ctx.store, v.card, capability)) continue;
    const blocker = trackerIdSafe(capability);
    const blocked = trackerIdSafe(v.card);
    if (!blocker.success || !blocked.success) continue;
    const done = await open.tracker.addBlocks(blocker.data, blocked.data);
    if (done.ok) ctx.store.appendEvent(LINKED, { card: v.card, capability, project: key.project });
  }
}

/** The build cards of a verdict's causes, or null when one has no card yet. */
function capabilitiesOf(
  store: Store,
  config: Config,
  merges: Merges,
  v: Verdict,
): Map<string, Key> | null {
  const out = new Map<string, Key>();
  for (const c of v.causes) {
    const key = keyOf(merges, c.project, c.resource);
    const held = claimOf(store, config, merges, key);
    if (held.state !== "created") return null;
    out.set(held.card, key);
  }
  return out;
}

const reopenedFor = (store: Store, card: string): Set<string> =>
  new Set(
    store
      .cardEventsOfKind(card, REOPENED)
      .flatMap((e) => (Array.isArray(e.data.capabilities) ? e.data.capabilities : []))
      .filter((c): c is string => typeof c === "string"),
  );

/** Reopens the verification of each eligible verdict whose build cards are all Done and linked. */
function reopen(ctx: TickCtx, merges: Merges, waiting: readonly Verdict[]): void {
  const { store } = ctx;
  for (const v of waiting) {
    if (!v.eligible) continue;
    const caps = capabilitiesOf(store, ctx.config, merges, v);
    if (caps === null || caps.size === 0) continue;
    const ids = [...caps.keys()];
    if (!ids.every((id) => cardState(ctx, caps.get(id)?.project ?? "", id) === "done")) continue;
    if (!ids.every((id) => linkedPair(store, v.card, id))) continue;
    store.atomicallyNow(() => {
      const before = reopenedFor(store, v.card);
      if (ids.some((id) => before.has(id))) return;
      store.reopenVerification(v.card, `capability ${ids.join(", ")} is Done`, "tick");
      store.appendEvent(REOPENED, { card: v.card, capabilities: ids, commit: v.commit });
    });
  }
}

/** Runs the step. A failure of one key leaves the others to the same pass. */
export async function capabilityStep(ctx: TickCtx): Promise<void> {
  const { store } = ctx;
  const waiting = waitingVerdicts(store);
  if (waiting.length === 0) return;
  const merges = gapMerges(store);
  const byKey = new Map<string, { key: Key; waiting: Verdict[] }>();
  for (const v of waiting)
    for (const c of v.causes) {
      const key = keyOf(merges, c.project, c.resource);
      const held = byKey.get(keyText(key)) ?? { key, waiting: [] };
      if (!held.waiting.includes(v)) held.waiting.push(v);
      byKey.set(keyText(key), held);
    }
  for (const { key, waiting: who } of byKey.values()) {
    try {
      claim(store, ctx.config, merges, key);
      await fileCard(ctx, key, merges, who);
      const held = claimOf(store, ctx.config, merges, key);
      if (held.state === "created") await link(ctx, key, held.card, who);
    } catch (e) {
      recordError(ctx, key.project, null, "card", e);
    }
  }
  reopen(ctx, merges, waiting);
}

/**
 * What the blocker of a "cannot judge" verdict says: `files` when devd makes, links and reopens
 * the build card by itself, `done` when a build card was Done, devd reopened once and the
 * criterion still cannot run, else null: a person decides.
 */
export function capabilityNote(
  ctx: Pick<TickCtx, "store" | "config">,
  card: string,
  commit: string,
): { readonly kind: "files" | "done" | "unresolved"; readonly cards: readonly string[] } | null {
  const row = ctx.store.getPmvVerdict(card, commit);
  if (row === null) return null;
  const v = verdictOf(ctx.store, row);
  if (!v.eligible || v.causes.length === 0) return null;
  const merges = gapMerges(ctx.store);
  const cards: string[] = [];
  for (const c of v.causes) {
    const held = claimOf(ctx.store, ctx.config, merges, keyOf(merges, c.project, c.resource));
    if (held.state === "created") {
      if (!trackerIdSafe(held.card).success) return { kind: "unresolved", cards: [held.card] };
      if (cardState(ctx, c.project, held.card) === "canceled") return null;
      cards.push(held.card);
    }
  }
  const before = reopenedFor(ctx.store, card);
  return cards.some((id) => before.has(id)) ? { kind: "done", cards } : { kind: "files", cards };
}
