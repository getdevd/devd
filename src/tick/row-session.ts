import { engineerName, storedKey, verifierName } from "../core/ids.ts";
import type { SessionRow, Store } from "../core/store.ts";

/**
 * The session a scan row names on its machine. The row's address is `<machine>/<name>`: a verifier
 * row names `ver:<card>`, any other row the card's Engineer. A verifier of a card whose Engineer
 * runs on another machine has no Engineer name on its own machine.
 */
export function rowNamedSession(
  store: Pick<Store, "sessionsNamed">,
  card: string,
  machine: string,
  address: unknown,
): SessionRow | undefined {
  const ver = verifierName(storedKey(card));
  const name = address === `${machine}/${ver}` ? ver : engineerName(storedKey(card));
  return store.sessionsNamed(name).findLast((r) => r.machine === machine);
}
