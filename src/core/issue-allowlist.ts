import type { Config } from "./config.ts";
import { isUnresolvedKey, trackerIdOf } from "./ids.ts";

/**
 * True when the project has no allowlist, or lists this card. The list holds tracker ids, so a
 * card's key matches by its id part; an `unresolved_` key matches nothing. A list never spans projects.
 */
export function issueListed(
  config: Pick<Config, "projects"> | undefined,
  project: string | null | undefined,
  card: string,
): boolean {
  if (project === null || project === undefined) return true;
  const list = config?.projects?.[project]?.issue_allowlist;
  return (
    list === undefined ||
    list.includes(card) ||
    (!isUnresolvedKey(card) && list.includes(trackerIdOf(card)))
  );
}

/** The refusal text for a card the project's allowlist leaves out, else null. */
export function issueAllowlistRefusal(
  config: Pick<Config, "projects"> | undefined,
  project: string | null | undefined,
  card: string,
): string | null {
  return issueListed(config, project, card)
    ? null
    : `${card} is not in the issue allowlist of project ${project}`;
}

/** True when this config sets an allowlist for the project, an empty one included. */
export const issueAllowlistConfigured = (
  config: Pick<Config, "projects"> | undefined,
  project: string | null | undefined,
): boolean =>
  project !== null &&
  project !== undefined &&
  config?.projects?.[project]?.issue_allowlist !== undefined;
