/** True on an install with no `machines` and no `hq`: the one machine runs every session itself. */
export const standaloneInstall = (config: {
  readonly machines?: unknown;
  readonly hq?: unknown;
}): boolean => config.machines === undefined && config.hq === undefined;

/**
 * True when the chief of staff is the only standing session: the config key
 * `chief_of_staff.alone` when set, else a one-machine install.
 */
export const chiefAlone = (config: {
  readonly machines?: unknown;
  readonly hq?: unknown;
  readonly chief_of_staff?: { readonly alone?: boolean | undefined } | undefined;
}): boolean => config.chief_of_staff?.alone ?? standaloneInstall(config);

/**
 * The addresses the chief of staff (`em`) reads as its own: `tl:<project>` of each project and
 * `ops` where the chief of staff is alone (`chiefAlone`), so no tech lead or operator session
 * exists. Empty otherwise.
 * Kept apart from `config.ts`, which the store may not import.
 */
export const standInAddresses = (config: {
  readonly machines?: unknown;
  readonly hq?: unknown;
  readonly chief_of_staff?: { readonly alone?: boolean | undefined } | undefined;
  readonly projects?: Readonly<Record<string, unknown>> | undefined;
}): readonly string[] =>
  chiefAlone(config) ? [...Object.keys(config.projects ?? {}).map((p) => `tl:${p}`), "ops"] : [];

/**
 * The first holder of what the tech lead of `project` would hold: `em` when `standIn` holds that
 * lead (no tech lead can exist), else `tl:<project>`.
 */
export const leadHolder = (standIn: readonly string[], project: string): string =>
  standIn.includes(`tl:${project}`) ? "em" : `tl:${project}`;
