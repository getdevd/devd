import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
/**
 * What a codex reviewer may run when it reads a checkout. Codex has no file tool, only a shell,
 * so each command it starts is checked here: one read-only program, plain arguments, and no path
 * outside the working directory. Anything else is a forbidden call.
 */

/** A permitted read: the program and its operands (the arguments that are not flags). */
export type ShellRead = { readonly program: string; readonly operands: string[] };

const PROGRAMS = new Set(["cat", "head", "tail", "sed", "rg", "grep", "ls", "find", "wc", "nl"]);
/** Flags that make a listed program run another program or write: never allowed. */
const BAD_FLAGS = new Set([
  "--pre",
  "--pre-glob",
  "-z",
  "--search-zip",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
  "--in-place",
  // Following a link can leave the working directory.
  "-L",
  "-R",
  "-follow",
  "--follow",
  "--dereference-recursive",
]);
/** A flag with its value joined by `=`, as `--pre=sh`. */
const flagName = (a: string): string => (a.startsWith("--") ? (a.split("=")[0] ?? a) : a);
/** The only `sed` script: print a line range. */
const SED_PRINT = /^[0-9,$]+p$/;
const MAX_OPERAND_CHARS = 200;
const MAX_OPERANDS = 8;

const WORD = /(?:[^\s'"`;&|<>$(){}\\*?[~]|'[^']*'|"[^"$`\\]*")+/y;

/** The words of a shell script that has no operator, expansion or redirection, else null. */
function words(script: string): string[] | null {
  const out: string[] = [];
  let at = 0;
  while (at < script.length) {
    const blank = /^[ \t]*/.exec(script.slice(at));
    at += blank?.[0].length ?? 0;
    if (at >= script.length) break;
    WORD.lastIndex = at;
    const m = WORD.exec(script);
    if (m === null) return null;
    out.push(m[0].replace(/'([^']*)'|"([^"]*)"/g, (_, single, double) => single ?? double));
    at = WORD.lastIndex;
  }
  return out;
}

/** The script of a `bash -lc <script>` command line, else null. */
function scriptOf(command: string): string | null {
  const m = /^(?:\/bin\/)?bash -lc (.*)$/s.exec(command.trim());
  const rest = m?.[1];
  if (rest === undefined) return null;
  const q = rest[0];
  if ((q === "'" || q === '"') && rest.endsWith(q) && rest.length >= 2) {
    // Codex quotes the whole script once; a quote inside a single-quoted script is written '"'"'.
    return q === "'" ? rest.slice(1, -1).replaceAll(`'"'"'`, "'") : rest.slice(1, -1);
  }
  return rest;
}

const outside = (w: string): boolean => w.startsWith("/") || w.split("/").includes("..");

/** The read a shell command line makes, or null when it is not a permitted read. */
export function shellRead(command: string): ShellRead | null {
  const script = scriptOf(command);
  const ws = script === null ? null : words(script);
  const program = ws?.[0];
  if (ws === null || program === undefined || !PROGRAMS.has(program)) return null;
  const args = ws.slice(1);
  if (args.some((a) => BAD_FLAGS.has(flagName(a)) || outside(a))) return null;
  // `-i` edits in place for sed but only ignores case for the search tools, so sed alone gets the
  // strict form: `-n`, a print script, then no flag at all.
  if (program === "sed") {
    const strict = args[0] === "-n" && SED_PRINT.test(args[1] ?? "");
    if (!strict || args.slice(2).some((a) => a.startsWith("-"))) return null;
  }
  const rest = program === "sed" ? args.slice(2) : args;
  const operands = rest
    .filter((a) => !a.startsWith("-"))
    .slice(0, MAX_OPERANDS)
    .map((a) => a.slice(0, MAX_OPERAND_CHARS));
  return { program, operands };
}

/** True when every operand that names an existing path resolves, links followed, inside `root`. */
export function insideRoot(root: string, operands: readonly string[]): boolean {
  const base = realpathSync(root);
  return operands.every((o) => {
    try {
      const real = realpathSync(resolve(base, o));
      return real === base || real.startsWith(`${base}${sep}`);
    } catch {
      // A name that is no path, such as a search pattern, reads nothing.
      return true;
    }
  });
}
