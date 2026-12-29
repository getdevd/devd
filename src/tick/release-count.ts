import { CardId } from "../core/ids.ts";
import type { TickCtx } from "./pass.ts";

const RELEASE_TITLE = /^Release (\d+\.\d+\.\d+)$/;

/** Merged cards since the last release that make the EM hear of it. */
const TELL_AT = 3;

/**
 * The landed commit of the card in `repo`: the repo landing of a card of several repositories,
 * the card's landing commit for a card of this one repo. Undefined when the card has no part
 * in `repo` or shipped nothing there; null when its part there has no landing yet.
 * @public The release rules select cards with it.
 */
export function landedIn(
  ctx: Pick<TickCtx, "store">,
  card: { readonly card_id: string; readonly repo: string | null },
  repo: string,
): string | null | undefined {
  const rows = ctx.store.repoLandings(card.card_id);
  if (rows.length > 0) {
    const row = rows.find((l) => l.repo === repo);
    // A row whose commit is its own base: the card shipped nothing in this repo.
    return row === undefined || row.commit_sha === row.base_commit ? undefined : row.commit_sha;
  }
  if (card.repo !== repo) return undefined;
  const id = CardId.safeParse(card.card_id);
  return id.success ? ctx.store.landingCommit(id.data) : null;
}

/**
 * Counts the merged cards of `repo` after the newest merged `Release X.Y.Z` card. Release
 * cards never count. With no merged release card the count is not made (null).
 */
function countSinceRelease(
  ctx: Pick<TickCtx, "store">,
  repo: string,
): { readonly last: string; readonly count: number } | null {
  const merged = ctx.store
    .listCards()
    .filter((r) => r.merge_time !== null && landedIn(ctx, r, repo) !== undefined);
  const isRelease = (card: string): boolean =>
    RELEASE_TITLE.test(ctx.store.latestCardText(card)?.title ?? "");
  let last: { card: string; at: number } | null = null;
  for (const r of merged) {
    if (!isRelease(r.card_id)) continue;
    const at = r.merge_time ?? 0;
    if (last === null || at > last.at) last = { card: r.card_id, at };
  }
  if (last === null) return null;
  const cut = last.at;
  const count = merged.filter((r) => (r.merge_time ?? 0) > cut && !isRelease(r.card_id)).length;
  return { last: last.card, count };
}

/**
 * Rule: at 3 or more merged cards since the last release card, tells the EM once per
 * last-release card. The `release.count-told` event holds that card id and is written before
 * the tell, so a restart sends no second tell.
 * The count never starts a release card.
 */
export async function tellReleaseCount(
  ctx: Pick<TickCtx, "store" | "config" | "tell">,
  project: string,
): Promise<void> {
  const repo = ctx.config.projects?.[project]?.repo;
  if (repo === undefined) return;
  const since = countSinceRelease(ctx, repo);
  if (since === null || since.count < TELL_AT) return;
  if (ctx.store.eventsOfKind("release.count-told").some((e) => e.data.card === since.last)) return;
  // The event comes first: a restart or a crash after it sends no second tell. A crash
  // between the write and the tell loses this notice; the release step tells the next start.
  ctx.store.appendEvent("release.count-told", { card: since.last, count: since.count });
  const line = `devd tick: ${since.count} cards merged since release card ${since.last}; a release may be due`;
  await ctx.tell(["tell", "em", line], undefined, undefined, "release-count");
}
