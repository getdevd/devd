import type { Config } from "../core/config.ts";
import { type DesignRead, type DesignSource, readDesign } from "../core/design-doc.ts";
import type { Store } from "../core/store.ts";
import { buildConnection, tlConnectionEnvFor } from "../trackers/cards.ts";
import type { CliDeps } from "./deps.ts";

/** The tracker reader of the design document's connection, or null when it cannot be opened. */
function designSource(config: Config, home: string, deps: CliDeps): DesignSource | null {
  const design = config.design_doc;
  const connection = design === undefined ? undefined : config.connections?.[design.connection];
  if (design === undefined || connection === undefined) return null;
  const env = tlConnectionEnvFor(config, design.connection, deps.env, home);
  const built = buildConnection(
    config,
    { name: design.connection, connection },
    env,
    deps.tracker,
    home,
  );
  return built.ok ? built.value.tracker : null;
}

/**
 * The approved design for a review or a verifier start: from the tracker, else the last
 * stored snapshot (stale), else null. Null too when the config has no `design_doc`.
 */
export async function loadDesign(
  config: Config,
  home: string,
  deps: CliDeps,
  store: Store,
): Promise<DesignRead | null> {
  const docId = config.design_doc?.id;
  if (docId === undefined) return null;
  return readDesign({ store, docId, source: designSource(config, home, deps) });
}
