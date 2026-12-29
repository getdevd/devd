/** The names of the machine capabilities that a criterion may list in `tools`. */

/** The capabilities whose answer depends on the project: they are stored under the project. */
export const PROJECT_CAPABILITIES: readonly string[] = ["staging-signin", "tracker-key"];
/** The other named capabilities of the table, checked once per machine. */
const MACHINE_CAPABILITIES: readonly string[] = ["browser"];

/** `tool-<name>`: a program on the path. The name is one or more of letters, digits and `._+-`. */
export const TOOL_NAME = /^tool-[A-Za-z0-9._+-]+$/;

/** The names that the table has before a repo config adds to it. */
export const BUILTIN_CAPABILITIES: readonly string[] = [
  ...PROJECT_CAPABILITIES,
  ...MACHINE_CAPABILITIES,
];

/** True for a capability name of the table: a built-in one, a `tool-<name>` or one of `extra`. */
export function isCapabilityName(name: string, extra: readonly string[] = []): boolean {
  return BUILTIN_CAPABILITIES.includes(name) || TOOL_NAME.test(name) || extra.includes(name);
}

/** The valid names, in words, for a finding of spec review. */
export function validCapabilityNames(extra: readonly string[] = []): string {
  return [...BUILTIN_CAPABILITIES, "tool-<program>", ...extra].join(", ");
}
