/** A fold file's text and the `name` and `version` it declares. */
export type FoldFile = { readonly name: string; readonly version: number; readonly text: string };

/** The fold a file under src/core/folds declares, or null for a file that declares none. */
export function foldFileOf(text: string): FoldFile | null {
  const name = /^\s*name: "([^"]+)",$/m.exec(text)?.[1];
  const version = /^\s*version: (\d+),$/m.exec(text)?.[1];
  if (name === undefined || version === undefined) return null;
  return { name, version: Number(version), text };
}

/**
 * The folds whose definition changed since the release while their `version` did not rise,
 * by name. A fold that is new, or whose text is the same, is fine.
 */
export function foldVersionProblems(
  released: readonly FoldFile[],
  current: readonly FoldFile[],
): string[] {
  const before = new Map(released.map((f) => [f.name, f]));
  const problems: string[] = [];
  for (const f of current) {
    const old = before.get(f.name);
    if (old === undefined || old.text === f.text) continue;
    if (f.version <= old.version)
      problems.push(`${f.name}: the definition changed but version stays ${f.version}`);
  }
  return problems;
}
