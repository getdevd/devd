import type { EventRow } from "../core/store.ts";

/** Which repository of a card one reader means: its configured key and its path on this machine. */
export type PushRepo = {
  readonly key: string | undefined;
  readonly path: string;
  /** How many repositories the card has. */
  readonly cardRepos: number;
};

/**
 * Whether a `ship.pushed` event names the repository `want`. The key is the same on each
 * machine, so it decides when the event holds one. An event with no key names the only
 * repository of a card with one; for a card with more, the path decides, as it did.
 */
export function pushIsOfRepo(data: EventRow["data"], want: PushRepo): boolean {
  const key = data.repo_key;
  if (typeof key === "string" && want.key !== undefined) return key === want.key;
  if ((typeof key !== "string" || want.key === undefined) && want.cardRepos === 1) return true;
  return data.repo === want.path;
}
