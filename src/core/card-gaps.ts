import { describeCriteriaError, readCriteria } from "./card-criteria.ts";
import { describeDecidedError, parseDecided } from "./card-sections.ts";
import type { Config } from "./config.ts";
import { repoLines, resolveCardRepos } from "./repositories.ts";
import type { Store } from "./store.ts";

/** What a spawn reads besides the card text: the stored membership and the prior session's repo. */
type CardGapInputs = {
  readonly description: string;
  readonly stored: readonly string[];
  readonly prior?: string | undefined;
};

/**
 * The fields a card lacks for a spawn, one text each, in a fixed order: the repo, the numbered
 * criteria, a malformed criterion number, a Decided section that does not parse. The repo gap is
 * the refusal of `resolveCardRepos` with the inputs a spawn uses, so a card whose repo resolves
 * has none. An empty list means the card has no gap.
 */
function cardGaps(config: Config, project: string, from: CardGapInputs): string[] {
  const gaps: string[] = [];
  const repos = resolveCardRepos(config, project, {
    stored: from.stored,
    flags: [],
    prior: from.prior,
    lines: repoLines(from.description),
  });
  if (!repos.ok) gaps.push(`repo: ${repos.error}`);
  const criteria = readCriteria(from.description);
  if (!criteria.ok) gaps.push(describeCriteriaError(criteria.error));
  else if (criteria.value.length === 0) gaps.push("no numbered acceptance criteria");
  const decided = parseDecided(from.description);
  if (!decided.ok) gaps.push(describeDecidedError(decided.error));
  return gaps;
}

/** `cardGaps` with the stored membership and the newest Engineer session read from the store. */
export function storedCardGaps(
  config: Config,
  store: Pick<Store, "cardRepos" | "newestEngineerSession">,
  project: string,
  card: string,
  description: string,
): string[] {
  const session = store.newestEngineerSession(card);
  return cardGaps(config, project, {
    description,
    stored: store.cardRepos(card),
    prior: session?.project === project ? (session.repo_key ?? undefined) : undefined,
  });
}
