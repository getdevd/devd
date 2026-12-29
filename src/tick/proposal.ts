import { z } from "zod";
import { engineerName, storedKey } from "../core/ids.ts";
import type { Store } from "../core/store.ts";

/** An Engineer's proposed text for its card, and how the proposal ended. */
export type Proposal = {
  /** The id of the `card.proposed` event. */
  readonly id: number;
  readonly card: string;
  readonly project: string;
  readonly by: string;
  readonly reason: string;
  readonly title: string;
  readonly body: string;
  /** The hash of the card text the proposal was made on. */
  readonly baseHash: string;
  readonly diff: string;
  readonly at: number;
  readonly status: "open" | ProposalEnd;
};

const ProposalEnd = z.enum(["accepted", "rejected", "stale", "spec-failed"]);
export type ProposalEnd = z.infer<typeof ProposalEnd>;

const PROPOSED = "card.proposed";
const CLOSED = "card.proposal-closed";
const REMIND_TL_MS = 30 * 60_000;
const REMIND_EM_MS = 60 * 60_000;

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The common-line count of the tails `x[i..]` and `y[j..]`, for every `i` and `j`. */
function commonTails(x: readonly string[], y: readonly string[]): (i: number, j: number) => number {
  const w = y.length + 1;
  const t = new Array<number>((x.length + 1) * w).fill(0);
  const at = (i: number, j: number) => t[i * w + j] ?? 0;
  for (let i = x.length - 1; i >= 0; i--)
    for (let j = y.length - 1; j >= 0; j--)
      t[i * w + j] = x[i] === y[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
  return at;
}

/** A line diff: `-` for a line only in `a`, `+` for a line only in `b`; unchanged lines are left out. */
export function lineDiff(a: string, b: string): string {
  const x = a.split("\n");
  const y = b.split("\n");
  const common = commonTails(x, y);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && x[i] === y[j]) {
      i++;
      j++;
    } else if (j < y.length && (i >= x.length || common(i, j + 1) > common(i + 1, j))) {
      out.push(`+ ${y[j++]}`);
    } else {
      out.push(`- ${x[i++]}`);
    }
  }
  return out.join("\n");
}

/**
 * Stores one proposal and the one ask that carries its id; the ask goes to the card's TL. Gives
 * the proposal id and the ask number (null when no ask is sent). They are two different numbers.
 */
export function recordProposal(
  store: Store,
  p: Omit<Proposal, "id" | "at" | "status">,
  o: { readonly notify?: boolean } = {},
): { readonly id: number; readonly ask: number | null } {
  return store.atomically(() => {
    const id = store.appendEvent(PROPOSED, {
      card: p.card,
      project: p.project,
      by: p.by,
      reason: p.reason,
      title: p.title,
      body: p.body,
      base_hash: p.baseHash,
      diff: p.diff,
    });
    // A proposal that code reviews itself (the block decider) asks nobody.
    if (o.notify === false) return { id, ask: null };
    const ask = store.addDevdMessage({
      kind: "card-proposal",
      type: "ask",
      from: engineerName(storedKey(p.card)),
      to: `tl:${p.project}`,
      card_id: p.card,
      text:
        `${p.by} proposes a change to the text of ${p.card}. Proposal id: ${id}.\n` +
        `Reason: ${p.reason}\n\nDiff:\n${p.diff}\n\n` +
        `Accept: devd card accept ${id}\nReject: devd card reject ${id} --reason "<text>"`,
    });
    return { id, ask };
  });
}

/** The number of the ask that carries this proposal, or null when it is no proposal or has no ask. */
export const askOfProposal = (store: Store, id: number): number | null => store.proposalAskId(id);

type Reads = Pick<Store, "eventsOfKind" | "eventWhere">;

function toProposal(store: Reads, id: number): Proposal | null {
  const e = store.eventsOfKind(PROPOSED).find((r) => r.id === id);
  if (e === undefined) return null;
  const end = store.eventWhere(CLOSED, { proposal: id }, "newest");
  const ended = end === null ? null : ProposalEnd.safeParse(end.data.status);
  const status = ended?.success ? ended.data : "open";
  return {
    id,
    card: str(e.data.card),
    project: str(e.data.project),
    by: str(e.data.by),
    reason: str(e.data.reason),
    title: str(e.data.title),
    body: str(e.data.body),
    baseHash: str(e.data.base_hash),
    diff: str(e.data.diff),
    at: e.at,
    status,
  };
}

/** The proposal with this id, or null. */
export const getProposal = (store: Store, id: number): Proposal | null => toProposal(store, id);

/** Closes a proposal; false when it was not open. */
export function closeProposal(store: Store, id: number, status: ProposalEnd, by: string): boolean {
  return store.atomicallyNow(() => {
    if (store.eventExists(CLOSED, { proposal: id })) return false;
    store.appendEvent(CLOSED, { proposal: id, status, by });
    return true;
  });
}

/**
 * The proposal that the `card-proposal` ask `ask` carries, or null when the ask is of another kind
 * or names no stored proposal of its card. The id is the one that `recordProposal` wrote in the text.
 */
export function proposalOfAsk(
  store: Reads,
  ask: {
    readonly message_kind?: string | null | undefined;
    readonly text: string;
    readonly card_id?: string | null | undefined;
  },
): Proposal | null {
  if (ask.message_kind !== "card-proposal") return null;
  const id = /Proposal id: (\d+)\./.exec(ask.text)?.[1];
  const p = id === undefined ? null : toProposal(store, Number(id));
  return p !== null && p.card === ask.card_id ? p : null;
}

/**
 * The ask as a block of its sender. A proposal ask is sent from the address of the card's Engineer,
 * which names no session row, so its sender is the session that made the proposal.
 */
export function asBlock<A extends { readonly from_addr: string }>(
  store: Reads,
  ask: A & Parameters<typeof proposalOfAsk>[1],
): A {
  const p = proposalOfAsk(store, ask);
  return p === null ? ask : { ...ask, from_addr: p.by };
}

/** The proposals of a project that no one has answered. */
function openProposals(store: Store, project: string): Proposal[] {
  const closed = new Set(store.eventsOfKind(CLOSED).map((e) => e.data.proposal));
  return store
    .eventsOfKind(PROPOSED)
    .filter((e) => e.data.project === project && !closed.has(e.id))
    .map((e) => toProposal(store, e.id))
    .filter((p): p is Proposal => p !== null);
}

/**
 * An open proposal gets one reminder to the TL after 30 minutes and one message to the EM after
 * 60 minutes. A proposal answered before then gets none.
 */
export function remindProposals(ctx: { readonly store: Store }, project: string): void {
  const now = ctx.store.now();
  for (const p of openProposals(ctx.store, project)) {
    const age = now - p.at;
    if (age >= REMIND_TL_MS)
      ctx.store.sendOnce(
        "card.proposal-reminded",
        { key: `tl:${p.id}`, card: p.card },
        {
          kind: "proposal-waiting-30m",
          type: "message",
          to: `tl:${p.project}`,
          text: `Proposal ${p.id} for ${p.card} has waited 30 minutes. Answer it: devd card accept ${p.id} or devd card reject ${p.id} --reason "<text>".`,
        },
      );
    if (age >= REMIND_EM_MS)
      ctx.store.sendOnce(
        "card.proposal-reminded",
        { key: `em:${p.id}`, card: p.card },
        {
          kind: "proposal-waiting-60m",
          type: "message",
          to: "em",
          text: `Proposal ${p.id} for ${p.card} (${p.project}) has waited 60 minutes with no answer from the TL.`,
        },
      );
  }
}
