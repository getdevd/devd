/**
 * The launcher: it appends its own `pid lstart` line to the registry file ($1), and only then
 * runs claude. `exec` keeps the pid, so the line stays true for claude. A failed write
 * to the existing registry stops the chain. The optional strict evidence write is best effort.
 * The remaining arguments go to claude unchanged.
 */
export function registerScript(
  unsets: readonly string[],
  strict: boolean,
  program: string,
): string {
  return [
    "l=$(ps -o lstart= -p $$)",
    '[ -n "$l" ]',
    `printf '%s %s\\n' "$$" "$l" >> "$1"`,
    "shift",
    ...(strict
      ? [
          `{ (umask 077 && l=$(LC_ALL=C ps -o lstart= -p $$) && [ -n "$l" ] && printf '%s %s\\n' "$$" "$l" > "$1") || :; }`,
          "shift",
        ]
      : []),
    `exec env ${unsets.join(" ")} ${program} "$@"`,
  ].join(" && ");
}
