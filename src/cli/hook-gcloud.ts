import { join } from "node:path";
import { devdHome, loadConfig } from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import { err, type Result } from "../core/result.ts";
import { describeStoreError, Store, type StoreConfig } from "../core/store.ts";
import { describeInstance } from "../machines/gce-describe.ts";
import type { BashContext } from "../sessions/guard.ts";
import { refreshSessionCard } from "./card.ts";
import type { CliDeps } from "./deps.ts";

/** Opens the store; a path Bun cannot read (a directory) throws, and counts as a failed open. */
function openStore(
  path: string,
  config: StoreConfig | undefined,
  deps: CliDeps,
): Result<Store, string> {
  try {
    const store = Store.openAt(path, config, deps.clock);
    return store.ok ? store : err(describeStoreError(store.error));
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e));
  }
}

/**
 * Reads the session's card text from the devd store: `# <title>` and the description.
 * The store is opened only when the function is called, and closed again. The text is the
 * card as HQ reads it now, or the saved copy when HQ cannot answer.
 */
export function cardTextReader(deps: CliDeps): NonNullable<BashContext["readCardText"]> {
  return async () => {
    const card = deps.env.DEVD_CARD ?? "";
    if (card === "") return { ok: false, error: "the session has no card" };
    await refreshSessionCard(deps);
    const home = devdHome(deps.env);
    const config = loadConfig(join(home, "config.json"));
    const path = (config.ok ? config.value.db_path : undefined) ?? join(home, "devd.db");
    const store = openStore(path, config.ok ? config.value : undefined, deps);
    if (!store.ok) return { ok: false, error: `cannot open the devd store: ${store.error}` };
    try {
      // A session that started before the release has a bare id in `DEVD_CARD`; its row has the key.
      const session = store.value.getSession(deps.env.DEVD_SESSION_ID ?? "");
      const row = store.value.latestCardText(session?.card_id ?? card);
      if (row === null) return { ok: false, error: `no saved text for card ${card}` };
      return { ok: true, text: `# ${row.title}\n\n${row.description}` };
    } finally {
      store.value.close();
    }
  };
}

/**
 * Describes a GCE instance for the guard, in the hook's own environment so the same gcloud
 * defaults apply. `timeoutMs` is for tests.
 */
export function instanceDescriber(
  deps: CliDeps,
  logger: Logger,
  timeoutMs?: number,
): NonNullable<BashContext["describeInstance"]> {
  return (name, scope) =>
    describeInstance(name, scope, { clock: deps.clock, env: deps.env, logger }, timeoutMs);
}
