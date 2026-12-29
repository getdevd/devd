import { isAbsolute, normalize, relative, sep } from "node:path";
import type { RepoConfig } from "../core/config.ts";
import { err, ok, type Result } from "../core/result.ts";

/** The part of a check file the targeted list depends on. */
type TargetedCheck = { readonly targeted?: readonly string[] | undefined } & (
  | { readonly class: "no_behaviour" }
  | { readonly class: "fix_check"; readonly fix: { readonly test_files: readonly string[] } }
);

export type TargetedError =
  | { readonly kind: "no-targeted-cmd" }
  | { readonly kind: "no-targeted-tests" }
  | { readonly kind: "unknown-targeted-test"; readonly path: string }
  | { readonly kind: "fix-check-not-targeted"; readonly path: string };

const FILES_TOKEN = "{files}";

/**
 * The argument list for the targeted test runner: the template split on whitespace, with the
 * standalone `{files}` token replaced by one entry per path. No shell string is built, so a
 * path stays one argument whatever characters it holds.
 */
export function renderTargetedCmd(
  template: string,
  paths: readonly string[],
): Result<string[], TargetedError> {
  const tokens = template.split(/\s+/).filter((t) => t !== "");
  if (!tokens.includes(FILES_TOKEN) || tokens.length === 0) {
    return err({ kind: "no-targeted-cmd" });
  }
  return ok(tokens.flatMap((t) => (t === FILES_TOKEN ? [...paths] : [t])));
}

/**
 * The targeted test list of a check file, when it is valid. A `fix_check` needs a list whose
 * paths are tracked in HEAD's tree and match a `verify.test_globs` glob, and that holds each
 * `fix_check.test_files` entry. A `no_behaviour` check needs nothing: its list is ignored.
 */
export function checkTargeted(
  check: TargetedCheck,
  headTreeFiles: readonly string[],
  config: {
    readonly verify?:
      | Pick<NonNullable<RepoConfig["verify"]>, "targeted_cmd" | "test_globs">
      | undefined;
  },
): Result<readonly string[], TargetedError> {
  if (check.class === "no_behaviour") return ok([]);
  const list = check.targeted ?? [];
  if (list.length === 0) return err({ kind: "no-targeted-tests" });
  const globs = config.verify?.test_globs;
  const cmd = config.verify?.targeted_cmd;
  if (globs === undefined || cmd === undefined) return err({ kind: "no-targeted-cmd" });
  const tracked = new Set(headTreeFiles);
  const matchers = globs.map((g) => new Bun.Glob(g));
  for (const path of list) {
    if (!tracked.has(path) || !matchers.some((m) => m.match(path))) {
      return err({ kind: "unknown-targeted-test", path });
    }
  }
  for (const path of check.fix.test_files) {
    if (!list.includes(path)) return err({ kind: "fix-check-not-targeted", path });
  }
  return ok(list);
}

/** The answer of the affected-tests command: the test files, or why the scope is unknown. */
export type Affected =
  | { readonly known: true; readonly files: readonly string[] }
  | { readonly known: false; readonly reason: string };

/**
 * The test files that `affected_cmd` printed, as repo paths. A line is a repo path or an
 * absolute path inside `root`. The scope is unknown when it prints the one line `ALL`, or a
 * path that is outside `root`, not tracked in HEAD or matches no `test_globs` glob.
 */
export function parseAffected(
  stdout: string,
  root: string,
  tracked: ReadonlySet<string>,
  globs: readonly string[],
): Affected {
  const lines = stdout.split(/\r?\n/).filter((l) => l !== "");
  if (lines.some((l) => l.trim() === "ALL")) return { known: false, reason: "selector-said-all" };
  const matchers = globs.map((g) => new Bun.Glob(g));
  const files = new Set<string>();
  for (const line of lines) {
    const path = isAbsolute(line) ? relative(root, line) : normalize(line);
    const inside =
      path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
    if (!inside || !tracked.has(path) || !matchers.some((m) => m.match(path))) {
      return { known: false, reason: `not-a-test-file ${line}` };
    }
    files.add(path);
  }
  return { known: true, files: [...files].sort() };
}
