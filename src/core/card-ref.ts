import { bareIdCompat } from "./card-namespaces.ts";
import { type Config, namespacesReading, projectNamespace, projectTeams } from "./config.ts";
import { type CardKey, cardKey, LinearId, parseCardKey, UNRESOLVED_NAMESPACE } from "./ids.ts";
import { err, ok, type Result } from "./result.ts";

type ReadConfig = Pick<Config, "connections" | "projects">;

/** A card a person typed: a bare tracker id, or a key. */
export function isCardRef(value: string): boolean {
  return LinearId.safeParse(value).success || parseCardKey(value) !== null;
}

/** What a resolution may read: the title of a card of a namespace, by tracker id. */
export type TitleOf = (namespace: string, id: string) => string | undefined;

export type CardResolution = {
  /** A key; under the bare-id compat path, the id as it was given. */
  readonly key: string;
  /** The project whose connection a tracker call for the card uses; undefined when none reads it. */
  readonly project: string;
};

function teamOfId(id: string): string {
  return id.slice(0, id.lastIndexOf("-"));
}

/** The first project, in name order, of a namespace that reads a team. */
function firstReader(config: ReadConfig, namespace: string, team: string): string | undefined {
  return namespacesReading(config, team).get(namespace)?.[0];
}

function projectRefusal(
  config: ReadConfig,
  key: CardKey,
  project: string,
  team: string,
): string | null {
  const own = projectNamespace(config, project);
  const parsed = parseCardKey(key);
  if (own === undefined) return `project "${project}" has no connection`;
  if (own !== parsed?.namespace)
    return `card ${key} belongs to workspace ${parsed?.namespace}; project "${project}" is of workspace ${own}`;
  if (!projectTeams(config, project).includes(team))
    return `project "${project}" does not read team ${team}, so it cannot serve ${key}`;
  return null;
}

/** The refusal for a bare id that two namespaces read: both keys, each with its title. */
function ambiguity(id: string, namespaces: readonly string[], titleOf: TitleOf): string {
  const lines = [...namespaces].sort().map((ns) => {
    return `  ${cardKey(ns, id)}  ${titleOf(ns, id) ?? "(no title)"}`;
  });
  return `${id} is read by more than one workspace; give --project or the full key:\n${lines.join("\n")}`;
}

/** The namespace a bare id belongs to: the one that reads its team, else the caller's. */
function namespaceOfBare(
  config: ReadConfig,
  id: string,
  caller: string | undefined,
  titleOf: TitleOf,
): Result<string, string> {
  const team = teamOfId(id);
  const names = [...namespacesReading(config, team).keys()];
  const [only] = names;
  if (names.length === 0) return err(`no project reads team ${team}, so ${id} names no card`);
  if (names.length === 1 && only !== undefined) return ok(only);
  const callerNs = caller === undefined ? undefined : projectNamespace(config, caller);
  if (callerNs !== undefined && names.includes(callerNs)) return ok(callerNs);
  const lead = caller === undefined ? "" : `project "${caller}" does not read team ${team}; `;
  return err(`${lead}${ambiguity(id, names, titleOf)}`);
}

/**
 * The compat path: the id stays bare, and the project is the caller's, else the one project
 * that reads its team (or the only project).
 */
function bareResolution(
  config: ReadConfig,
  id: string,
  caller: string | undefined,
): Result<CardResolution, string> {
  const team = teamOfId(id);
  const names = Object.keys(config.projects ?? {}).sort();
  if (caller !== undefined && !names.includes(caller)) return err(`no project named "${caller}"`);
  const readers = names.filter((n) => projectTeams(config, n).includes(team));
  const only = names.length === 1 ? names : readers;
  const project = caller ?? (only.length === 1 ? only[0] : undefined);
  if (project === undefined) return err(`give --project: ${id} names no single project`);
  return ok({ key: id, project });
}

/**
 * D3 and D4: the key of a card a person typed, and the project that serves it. A key is used as
 * given. A bare id takes the one namespace that reads its team key; with two, `project` (the
 * flag, else the caller's own project) picks one. Every result passes the caller-project check
 * before any tracker call or write.
 */
export function resolveCard(
  config: ReadConfig,
  ref: string,
  at: { readonly project?: string | undefined; readonly titleOf?: TitleOf },
): Result<CardResolution, string> {
  const given = parseCardKey(ref);
  if (given === null && !LinearId.safeParse(ref).success)
    return err(`"${ref}" is not a card id or a card key`);
  if (given?.namespace === UNRESOLVED_NAMESPACE)
    return err(`${ref} is history only; no command takes it`);
  const id = given?.id ?? ref;
  const caller = at.project === undefined || at.project === "" ? undefined : at.project;
  if (bareIdCompat() && given === null) return bareResolution(config, id, caller);
  const found =
    given === null
      ? namespaceOfBare(config, id, caller, at.titleOf ?? (() => undefined))
      : ok(given.namespace);
  if (!found.ok) return found;
  const key = cardKey(found.value, id);
  const team = teamOfId(id);
  if (caller !== undefined) {
    const refused = projectRefusal(config, key, caller, team);
    return refused === null ? ok({ key, project: caller }) : err(refused);
  }
  const project = firstReader(config, found.value, team);
  if (project === undefined)
    return err(`no project of workspace ${found.value} reads team ${team}`);
  return ok({ key, project });
}
