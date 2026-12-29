/**
 * The bare-id compat path: while on, no connection has a namespace, so a card id stays as it
 * is typed or stored, the store runs no key migration and `keyIn` returns the id. The test
 * preload turns it on so the fixtures that predate the keys keep their bare ids. It is a
 * process switch, not a setting, and goes away when those fixtures are re-keyed.
 */
let bareCompat = process.env.DEVD_BARE_ID_COMPAT === "1";
export function setBareIdCompat(on: boolean): void {
  bareCompat = on;
}
export function bareIdCompat(): boolean {
  return bareCompat;
}

/**
 * Which namespace a project's cards live in and which team keys it reads. The shapes are the
 * parts of the config that these rules read, so the store can use them without importing the
 * config.
 */
export type NamespaceConnection =
  | {
      readonly kind: "linear";
      readonly workspace: string;
      readonly team: string;
      readonly teams?: readonly string[] | undefined;
    }
  | { readonly kind: "file" };

export type NamespaceConfig = {
  readonly connections?: Readonly<Record<string, NamespaceConnection>> | undefined;
  readonly projects?:
    | Readonly<
        Record<
          string,
          {
            readonly connection?: string | undefined;
            readonly teams?: readonly string[] | undefined;
          }
        >
      >
    | undefined;
};

/**
 * Every team key of a Linear connection: its `teams` once a project has merged them in, else
 * its own `team`. None for a file.
 */
export function teamsOf(connection: NamespaceConnection | undefined): readonly string[] {
  return connection?.kind === "linear" ? (connection.teams ?? [connection.team]) : [];
}

/**
 * The namespace of a connection's cards: the workspace of a Linear connection, `file-<name>`
 * for a file connection. The workspace qualifies, not the connection name: two connections of
 * one workspace read the same cards.
 */
export function namespaceOf(config: NamespaceConfig, connectionName: string): string | undefined {
  if (bareCompat) return undefined;
  const c = config.connections?.[connectionName];
  if (c === undefined) return undefined;
  return c.kind === "linear" ? c.workspace : `file-${connectionName}`;
}

/** The namespace of the connection of a project; undefined when it has none. */
export function projectNamespace(config: NamespaceConfig, project: string): string | undefined {
  const connection = config.projects?.[project]?.connection;
  return connection === undefined ? undefined : namespaceOf(config, connection);
}

/** The team keys a project reads: its `teams`, else the `team` of its connection. */
export function projectTeams(config: NamespaceConfig, project: string): readonly string[] {
  const own = config.projects?.[project];
  if (own?.connection === undefined) return [];
  const connection = config.connections?.[own.connection];
  if (connection?.kind === "file") return own.teams ?? [];
  const teams = teamsOf(connection);
  return teams.length === 0 ? [] : (own.teams ?? teams);
}

/**
 * Every namespace that reads a team key, with the projects that read it (D3): a project reads
 * a team when its `teams`, else its Linear connection's `team`, lists it.
 */
export function namespacesReading(
  config: NamespaceConfig,
  team: string,
): ReadonlyMap<string, readonly string[]> {
  const found = new Map<string, string[]>();
  for (const name of Object.keys(config.projects ?? {}).sort()) {
    const ns = projectNamespace(config, name);
    if (ns === undefined || !projectTeams(config, name).includes(team)) continue;
    found.set(ns, [...(found.get(ns) ?? []), name]);
  }
  return found;
}
