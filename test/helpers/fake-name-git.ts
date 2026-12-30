const quoted = (t: string) => t.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");

/** The `-e` terms of a git grep call. */
function termsOf(args: readonly string[]): string[] {
  return args.flatMap((a, i) => (a === "-e" ? [args[i + 1] ?? ""] : []));
}

/** The word-search form: `ref:path\0term` for each file that holds the term as a word. */
function wordHits(files: Record<string, string>, terms: string[]): string[] {
  const out: string[] = [];
  for (const [name, text] of Object.entries(files)) {
    for (const t of terms) {
      if (new RegExp(`(^|\\W)${quoted(t)}(\\W|$)`).test(text))
        out.push(`origin/main:${name}\0${t}`);
    }
  }
  return out;
}

/** The stem-search form: each case-insensitive match of the regex terms, without file names. */
function stemHits(files: Record<string, string>, terms: string[]): string[] {
  return Object.values(files).flatMap((text) =>
    terms.flatMap((t) => [...text.matchAll(new RegExp(t, "gi"))].map((m) => m[0])),
  );
}

/** The files that a literal pathspec after `--` leaves; all of them when the call has none. */
function scopeOf(files: Record<string, string>, args: readonly string[]): Record<string, string> {
  const at = args.indexOf("--");
  const spec = at < 0 ? undefined : args[at + 1]?.replace(/^:\(literal\)/, "");
  if (spec === undefined) return files;
  return Object.fromEntries(
    Object.entries(files).filter(([f]) => f === spec || f.startsWith(`${spec}/`)),
  );
}

/** The commands whose answer never depends on the files. */
const FIXED: Readonly<Record<string, string>> = {
  fetch: "",
  "ls-remote": `${"deadbeef".padEnd(40, "0")}\tHEAD\n`,
  "cat-file": "commit\n",
  "rev-parse": "deadbeef\n",
};

/**
 * An in-memory stand-in for the git commands of the spec-review name check: `rev-parse`,
 * `ls-tree` and the two `grep` forms, over a map of file name to text.
 */
export function fakeNameGit(files: Record<string, string>) {
  return (args: readonly string[]): string | null => {
    const [cmd] = args;
    const fixed = FIXED[cmd ?? ""];
    if (fixed !== undefined) return fixed;
    if (cmd === "ls-tree") return `${Object.keys(files).join("\n")}\n`;
    if (cmd !== "grep") return null;
    const terms = termsOf(args);
    const scoped = scopeOf(files, args);
    const hits = args.includes("-E") ? stemHits(scoped, terms) : wordHits(scoped, terms);
    return hits.length === 0 ? "" : `${hits.join("\n")}\n`;
  };
}
