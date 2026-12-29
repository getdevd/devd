/**
 * The test paths that run with bare card ids off: a file whose path starts with one of these
 * has card keys, as production has. Every other file keeps bare ids until its fixtures are
 * re-keyed and its directory is added here. The preload reads the path from `Bun.main` before each
 * test; it names the file of that test, also in a run of several files in one process. The last slice removes the switch and this list.
 */
export const STRICT_ID_PATHS: readonly string[] = ["test/unit/cli", "test/unit/core"];

/** Whether the test file at `path` (absolute or relative to the repo root) runs with card keys. */
export function isStrictIdFile(path: string, root: string = process.cwd()): boolean {
  const rel = path.startsWith(root) ? path.slice(root.length).replace(/^\/+/, "") : path;
  return STRICT_ID_PATHS.some((p) => rel === p || rel.startsWith(`${p}/`));
}
