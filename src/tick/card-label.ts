import { type NamespaceConfig, namespacesReading } from "../core/card-namespaces.ts";
import { parseCardKey } from "../core/ids.ts";

/**
 * How a tick message to a person names a card (D3): the bare tracker id when exactly one
 * namespace reads its team key, the key otherwise. A value that is not a key stays as it is.
 * Commands in a message keep the key: only the prose label uses this.
 */
export function cardLabel(config: NamespaceConfig, card: string): string {
  const parsed = parseCardKey(card);
  if (parsed === null) return card;
  const team = parsed.id.slice(0, parsed.id.lastIndexOf("-"));
  const readers = namespacesReading(config, team);
  return readers.size === 1 && readers.has(parsed.namespace) ? parsed.id : card;
}
