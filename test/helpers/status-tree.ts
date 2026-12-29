/**
 * The `git status --porcelain` output of a small tree, as git prints it: a modified tracked
 * file is ` M path`; an untracked file is `?? path`. Without `--untracked-files=all`, git
 * names a folder that holds no tracked file once, as `?? folder/`.
 */
export type StatusTree = {
  /** Untracked files. */
  readonly untracked: readonly string[];
  /** Tracked files with a change. */
  readonly modified?: readonly string[];
  /** Folders that hold a tracked file. */
  readonly trackedDirs?: readonly string[];
};

/** The status lines of `tree` for the status arguments `args`. */
export function porcelain(tree: StatusTree, args: readonly string[]): string {
  const all = args.includes("--untracked-files=all");
  const tracked = new Set(tree.trackedDirs ?? []);
  const untracked = new Set<string>();
  for (const file of tree.untracked) {
    const top = file.split("/")[0] ?? file;
    untracked.add(all || !file.includes("/") || tracked.has(top) ? file : `${top}/`);
  }
  const lines = [
    ...(tree.modified ?? []).map((f) => ` M ${f}`),
    ...[...untracked].map((f) => `?? ${f}`),
  ];
  return lines.map((l) => `${l}\n`).join("");
}
