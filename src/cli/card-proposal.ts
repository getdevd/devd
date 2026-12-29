import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { textSha } from "../core/card-state.ts";
import type { Config } from "../core/config.ts";
import { devdTemp, pidOwner } from "../core/devd-temp.ts";
import { cardRef, trackerIdOf } from "../core/ids.ts";
import { err, ok, type Result } from "../core/result.ts";
import { mayActAs } from "../core/role-rank.ts";
import { projectEvidence } from "../core/spec-evidence.ts";
import { callerOf } from "../messages/address.ts";
import { actorOf, hashOf, recordCardEdit } from "../tick/card-rev.ts";
import { openReplyAsk } from "../tick/open-wait.ts";
import {
  askOfProposal,
  closeProposal,
  getProposal,
  lineDiff,
  type Proposal,
  recordProposal,
} from "../tick/proposal.ts";
import {
  type CardCache,
  type CardError,
  editCard,
  type OpenConnection,
  showCardBody,
  writeRefusal,
} from "../trackers/cards.ts";
import { type CliDeps, EXIT_OK, EXIT_REVIEW_RATE_LIMITED } from "./deps.ts";
import { callerEnv, projectCallerId } from "./session-project.ts";

/** One spec review of a draft file, as `devd review spec`: its exit code. Router wires it in. */
export type SpecReview = (
  args: readonly string[],
  config: Config,
  home: string,
  shell: CliDeps,
  onStoredVerdict: (verdict: "PASS" | "FAIL") => void,
) => Promise<number>;

type Out = { readonly json: unknown; readonly text: string };

const refused = (detail: string): Result<Out, CardError> => err({ kind: "refused", detail });

/** The longest the findings of a failed spec review may be in the message to the TL. */
const FINDINGS_MAX = 6000;

/**
 * `devd card propose`: stores the proposal and sends the card's TL one ask. The card text does
 * not change. The caller must be the Engineer session of the card; `engineerCheck` says why not.
 */
export async function proposeAction(
  cache: CardCache,
  open: OpenConnection,
  id: string,
  body: string,
  reason: string,
  engineerCheck: string | null,
  env: CliDeps["env"],
): Promise<Result<Out, CardError>> {
  if (engineerCheck !== null) return refused(engineerCheck);
  const sid = projectCallerId(env) ?? "";
  const session = cache.store.getSession(sid);
  if (session === null || session.role !== "engineer" || session.card_id !== id)
    return refused(`only the Engineer of ${id} may propose a change to its text`);
  const current = await showCardBody(cache, open, trackerIdOf(id));
  if (!current.ok) return current;
  const { title, description } = current.value;
  if (description === body) return refused(`the proposed text of ${id} equals its current text`);
  const recorded = recordProposal(cache.store, {
    card: id,
    project: session.project ?? open.devdProject ?? "",
    by: sid,
    reason,
    title,
    body,
    baseHash: hashOf(title, description),
    diff: lineDiff(description, body),
  });
  const { id: proposal, ask } = recorded;
  return ok({
    json: { id, proposal, ask, proposed: true },
    text:
      `proposed a change to ${id}: proposal ${proposal}; the TL has been asked (ask ${ask})\n` +
      `To wait for the answer: devd waiting "the answer to proposal ${proposal}" --until reply:${ask}\n` +
      `The proposal number ${proposal} is not an ask: do not wait on it`,
  });
}

/** Why this caller may not answer the proposal, or null: a TL of its project, an EM or the owner. */
function answerRefusal(cache: CardCache, env: CliDeps["env"], p: Proposal): string | null {
  const caller = callerOf(callerEnv(env), cache.store);
  if (!caller.ok) return caller.error;
  if (caller.value.kind === "owner") return null;
  const row = caller.value.kind === "session" ? cache.store.getSession(caller.value.from) : null;
  if (row === null || !mayActAs(row.role, "tl"))
    return `only a TL, an EM or the owner may answer a proposal (${caller.value.from} may not)`;
  if (row.role === "tl" && row.project !== p.project)
    return `proposal ${p.id} belongs to project ${p.project}, not ${row.project}`;
  return null;
}

/** The proposal, when this caller may answer it and it is open; else the refusal. */
function openFor(
  cache: CardCache,
  env: CliDeps["env"],
  proposal: number,
  identity: string | null,
): Proposal | Result<Out, CardError> {
  if (identity !== null) return refused(identity);
  const p = getProposal(cache.store, proposal);
  if (p === null) return refused(`there is no proposal ${proposal}`);
  const why = answerRefusal(cache, env, p);
  if (why !== null) return refused(why);
  if (p.status !== "open") return refused(`proposal ${proposal} is not open: it is ${p.status}`);
  return p;
}

const isRefusal = (v: Proposal | Result<Out, CardError>): v is Result<Out, CardError> => "ok" in v;

/** The reviewer's output of one spec review of the proposed text, and its exit code. */
type Seams = { readonly deps: CliDeps; readonly review: SpecReview | undefined };
type ReadySeams = { readonly deps: CliDeps; readonly review: SpecReview };

async function reviewDraft(
  p: Proposal,
  config: Config,
  home: string,
  { deps, review }: ReadySeams,
  environment: string | undefined,
): Promise<{
  readonly code: number;
  readonly text: string;
  readonly stored: "PASS" | "FAIL" | null;
}> {
  const file = join(devdTemp("card-proposal", pidOwner(), { env: deps.env }), "draft.md");
  writeFileSync(file, p.body);
  const lines: string[] = [];
  const quiet: CliDeps = {
    ...deps,
    out: (s: string) => void lines.push(s),
    err: (s: string) => void lines.push(s),
  };
  const args = [file, "--card", p.card, "--project", p.project];
  if (environment !== undefined) args.push("--evidence-env", environment);
  let stored: "PASS" | "FAIL" | null = null;
  const code = await review(args, config, home, quiet, (verdict) => {
    stored = verdict;
  });
  return { code, text: lines.join("").trim(), stored };
}

/** The refusal, and the proposal closed as stale, when the card text is not the text it was made on. */
async function staleRefusal(
  cache: CardCache,
  open: OpenConnection,
  p: Proposal,
  by: string,
): Promise<Result<Out, CardError> | null> {
  const current = await showCardBody(cache, open, trackerIdOf(p.card));
  if (!current.ok) return current;
  if (hashOf(current.value.title, current.value.description) === p.baseHash) return null;
  closeProposal(cache.store, p.id, "stale", by);
  return refused(
    `the text of ${p.card} changed since proposal ${p.id} was made; it is closed and the text stays`,
  );
}

/**
 * Where the verdict of a proposal goes. When the proposing session waits on an open ask to this
 * lead, the verdict is the reply to that ask, from the lead to the session, so the wait ends.
 * Else, when the proposal's own ask is still unanswered, the verdict is the reply to it.
 * Else it goes to the Engineer's address with no link.
 */
export function verdictRoute(
  store: CardCache["store"],
  p: Proposal,
): { readonly to: string; readonly reply_to?: number } {
  const ask = openReplyAsk(store, p.by);
  const sent = ask === null ? null : store.getMessage(ask);
  const open =
    ask !== null &&
    sent?.type === "ask" &&
    sent.from_addr === p.by &&
    sent.to_addr === `tl:${p.project}` &&
    store.firstReplyTo(ask) === null;
  if (open) return { to: p.by, reply_to: ask };
  // Else the ask that the proposal itself created is the one the Engineer waits on, whatever
  // address it was stored from.
  const own = askOfProposal(store, p.id);
  return own !== null && store.firstReplyTo(own) === null
    ? { to: `eng:${p.card}`, reply_to: own }
    : { to: `eng:${p.card}` };
}

/**
 * The body passed the spec review before the edit, and the saved text is that body: the revision
 * that the edit just made has the pass.
 */
function passReviewedBody(
  store: CardCache["store"],
  card: string,
  title: string,
  body: string,
): void {
  // Only the revision whose stored text is the reviewed body gets the pass: an edit that came
  // after the review's text moves the revision and the hash no longer matches.
  const row = store.cardState(card);
  if (row !== null && row.text_sha === textSha(title, body))
    store.applySpecVerdict(card, row.text_rev, "PASS");
}

/** How a reviewed proposal ended; no message is sent and nothing but the card and the proposal changes. */
export type Landed =
  | { readonly status: "accepted"; readonly title: string; readonly description: string }
  /** The text of the card is not the text of the proposal (the proposal is closed), or it cannot be read. */
  | { readonly status: "stale"; readonly result: Result<Out, CardError> }
  /** The spec review failed; the proposal is closed and the text stays. */
  | { readonly status: "spec-failed"; readonly review: string; readonly scoped: boolean }
  /** The review could not judge, or the card cannot be written; the proposal stays open. */
  | { readonly status: "refused"; readonly result: Result<Out, CardError> };

/** Who an edit is recorded for. */
export type EditActor = {
  readonly by: string;
  readonly actor: { readonly actor: string; readonly session: string | null };
  readonly command: string;
};

/**
 * The review and the edit of `devd card accept`: the proposed text is reviewed as a draft first,
 * and the card is edited only on a PASS. The text is read again after the review, so an edit made
 * during the review is kept and the proposal is closed as stale.
 */
export async function landProposal(
  cache: CardCache,
  open: OpenConnection,
  config: Config,
  home: string,
  seams: ReadySeams,
  p: Proposal,
  who: EditActor,
  environment?: string,
): Promise<Landed> {
  const outside = await writeRefusal(cache.store, open, cardRef(p.card));
  if (outside !== null) return { status: "refused", result: err(outside) };
  const fresh = await staleRefusal(cache, open, p, who.by);
  if (fresh !== null) return { status: "stale", result: fresh };
  const review = await reviewDraft(p, config, home, seams, environment);
  // A held provider is a wait: the proposal stays open and no failure message is sent.
  if (review.code === EXIT_REVIEW_RATE_LIMITED)
    return {
      status: "refused",
      result: refused(
        `the review model is at a usage limit, so proposal ${p.id} is still open; run it again after the hold (devd limit)\n${review.text}`,
      ),
    };
  if (review.code !== EXIT_OK) {
    const scoped = projectEvidence(config, p.project) !== undefined;
    if ((scoped || environment !== undefined) && review.stored !== "FAIL")
      return {
        status: "refused",
        result: refused(
          `review input or connection for proposal ${p.id} needs attention:\n${review.text}`,
        ),
      };
    closeProposal(cache.store, p.id, "spec-failed", who.by);
    return { status: "spec-failed", review: review.text, scoped };
  }
  // The review can take minutes: read the text again before the edit overwrites it.
  const unchanged = await staleRefusal(cache, open, p, who.by);
  if (unchanged !== null) return { status: "stale", result: unchanged };
  const edited = await editCard(cache, open, cardRef(p.card), { description: p.body });
  if (!edited.ok) return { status: "refused", result: edited };
  recordCardEdit(
    cache.store,
    p.card,
    { title: edited.value.card.title, description: edited.value.description },
    edited.value.before,
    {
      ...who.actor,
      command: who.command,
      proposer: actorOf(cache.store, { DEVD_SESSION_ID: p.by }).actor,
    },
  );
  passReviewedBody(cache.store, p.card, edited.value.card.title, p.body);
  closeProposal(cache.store, p.id, "accepted", who.by);
  return { status: "accepted", title: edited.value.card.title, description: p.body };
}

/**
 * `devd card accept <proposal>`: the proposed text is reviewed as a draft first, and the card
 * is edited only on a PASS, so a FAIL never changes the card. A card whose text changed since
 * the proposal is refused and the proposal is closed.
 */
export async function acceptAction(
  cache: CardCache,
  open: OpenConnection,
  config: Config,
  home: string,
  seams: Seams,
  proposal: number,
  identity: string | null,
  environment?: string,
): Promise<Result<Out, CardError>> {
  const { deps } = seams;
  if (seams.review === undefined) return refused("the spec review is not available here");
  const p = openFor(cache, deps.env, proposal, identity);
  if (isRefusal(p)) return p;
  const by = projectCallerId(deps.env) ?? "owner";
  const landed = await landProposal(
    cache,
    open,
    config,
    home,
    { deps, review: seams.review },
    p,
    { by, actor: actorOf(cache.store, callerEnv(deps.env)), command: "card accept" },
    environment,
  );
  if (landed.status === "refused" || landed.status === "stale") return landed.result;
  if (landed.status === "spec-failed") {
    const summary = landed.scoped
      ? "The authorized evidence reviewer can read the findings in the command output."
      : landed.review.slice(0, FINDINGS_MAX);
    cache.store.addDevdMessage({
      kind: "card-proposal-spec-failed",
      type: "message",
      from: "devd",
      to: `tl:${p.project}`,
      card_id: p.card,
      text: `The spec review of proposal ${p.id} for ${p.card} failed; the old text stays.\n\n${summary}`,
    });
    cache.store.addDevdMessage({
      kind: "card-proposal-rejected",
      type: "message",
      from: `tl:${p.project}`,
      ...verdictRoute(cache.store, p),
      card_id: p.card,
      text: `Proposal ${p.id} for ${p.card} failed the spec review; the old text stays.\n\n${summary}`,
    });
    return refused(
      `the spec review of proposal ${p.id} failed: the text of ${p.card} is unchanged\n${landed.review.slice(0, FINDINGS_MAX)}`,
    );
  }
  cache.store.addDevdMessage({
    kind: "card-proposal-accepted",
    type: "message",
    from: `tl:${p.project}`,
    ...verdictRoute(cache.store, p),
    card_id: p.card,
    text: `The criteria changed; continue on the new text. Proposal ${p.id} for ${p.card} was accepted.\n\nDiff:\n${p.diff}`,
  });
  return ok({
    json: { card: p.card, proposal: p.id, accepted: true },
    text: `accepted proposal ${p.id}: the text of ${p.card} is updated and passed spec review`,
  });
}

/** `devd card reject <proposal> --reason <text>`: the reason goes to the Engineer; the text stays. */
export async function rejectAction(
  cache: CardCache,
  open: OpenConnection,
  env: CliDeps["env"],
  proposal: number,
  reason: string,
  identity: string | null,
): Promise<Result<Out, CardError>> {
  const p = openFor(cache, env, proposal, identity);
  if (isRefusal(p)) return p;
  const outside = await writeRefusal(cache.store, open, cardRef(p.card));
  if (outside !== null) return err(outside);
  closeProposal(cache.store, p.id, "rejected", projectCallerId(env) ?? "owner");
  cache.store.addDevdMessage({
    kind: "card-proposal-rejected",
    type: "message",
    from: `tl:${p.project}`,
    ...verdictRoute(cache.store, p),
    card_id: p.card,
    text: `Proposal ${p.id} for ${p.card} was rejected: ${reason}`,
  });
  return ok({
    json: { card: p.card, proposal: p.id, rejected: true },
    text: `rejected proposal ${p.id}; the text of ${p.card} is unchanged`,
  });
}
