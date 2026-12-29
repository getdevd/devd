import { type CardResolution, isCardRef, resolveCard } from "../core/card-ref.ts";
import { type Config, namespaceOf, projectNamespace } from "../core/config.ts";
import type { Result } from "../core/result.ts";
import type { Store } from "../core/store.ts";
import type { CliDeps } from "./deps.ts";

/**
 * The key of a card a person typed (D4). The caller's project is `--project`, else `DEVD_PROJECT`
 * of the calling session. A title in a refusal is read from the tracker cache by any connection
 * of the namespace, newest first.
 */
export function resolveCardArg(
  config: Config,
  store: Store | undefined,
  deps: Pick<CliDeps, "env">,
  ref: string,
  flagProject?: string,
): Result<CardResolution, string> {
  const titleOf = (namespace: string, id: string): string | undefined =>
    store?.trackerCardRowsById(id).find((r) => namespaceOf(config, r.connection) === namespace)
      ?.title;
  const project = flagProject ?? (deps.env.DEVD_PROJECT || undefined);
  return resolveCard(config, ref, { project, titleOf });
}

/** The commands that name a card by `--card`, or by their first argument. */
const GATE_CARD: ReadonlyMap<string, "flag" | "first" | "after"> = new Map([
  ["review", "flag"],
  ["verify", "flag"],
  ["done", "flag"],
  ["ship", "first"],
  ["pmv", "first"],
  ["stuck", "flag"],
  ["handoff", "flag"],
  ["run", "first"],
]);

/** Where the card of a gate command sits in its arguments; -1 when the command names none. */
function cardAt(name: string, args: readonly string[]): number {
  const after =
    (name === "worktree" && args[0] === "remove") ||
    (name === "review" &&
      (args[0] === "spec-decide" || args[0] === "raise-cap" || args[0] === "waive"));
  if (after) return 1;
  const how = GATE_CARD.get(name);
  if (how === undefined) return -1;
  const reset =
    name === "verify" ? args.findIndex((a) => a === "--reset" || a === "--request-reset") : -1;
  if (reset >= 0) return reset + 1;
  const flag = args.indexOf("--card");
  if (how === "flag" || flag >= 0) return flag >= 0 ? flag + 1 : -1;
  return args.findIndex((a) => !a.startsWith("--"));
}

/**
 * D4 for the gate commands: a bare tracker id after `--card`, or the first argument of `ship`
 * and `pmv`, becomes the card's key, by `--project` or `DEVD_PROJECT`. A key, or no card,
 * stays as given. Returns the refusal text when the id has no single key.
 */
export function resolveGateCard(
  name: string,
  args: readonly string[],
  config: Config,
  deps: Pick<CliDeps, "env">,
): readonly string[] | string {
  // A config with no project of a connection knows no workspace: a card id stays as typed,
  // as in a store opened with no card-key world.
  if (!Object.keys(config.projects ?? {}).some((p) => projectNamespace(config, p) !== undefined))
    return args;
  const at = cardAt(name, args);
  const ref = args[at];
  if (at < 0 || ref === undefined || !isCardRef(ref)) return args;
  const project = args.indexOf("--project");
  const named = project >= 0 ? args[project + 1] : deps.env.DEVD_PROJECT || undefined;
  // A project with no connection serves no workspace: it picks no key, so the id resolves by its team.
  const unconnected = named !== undefined && projectNamespace(config, named) === undefined;
  const found = resolveCardArg(
    config,
    undefined,
    unconnected ? { env: { ...deps.env, DEVD_PROJECT: "" } } : deps,
    ref,
    unconnected ? undefined : named,
  );
  if (!found.ok) return found.error;
  return args.map((a, i) => (i === at ? found.value.key : a));
}
