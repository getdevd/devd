import { z } from "zod";
import { parseDecided } from "./card-sections.ts";

/**
 * Extra files: paths that a branch changes and the card's file list does not name. The file
 * list of a card is the path scopes of its Decided entries and the paths of its `## Files`
 * section. An Engineer adds an `Extra-file:` line to a commit message for each one; `devd
 * review` checks the lines before it calls the reviewer.
 */

/** The paths a `## Files` section names in backticks; null when the card has no such section. */
function filesSection(description: string): string[] | null {
  let inside = false;
  let fenced = false;
  let found = false;
  const files: string[] = [];
  for (const line of description.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    if (/^#{1,2} /.test(line)) {
      inside = /^## Files *$/.test(line.trimEnd()) && !found;
      found ||= inside;
      continue;
    }
    if (inside) for (const m of line.matchAll(/`([^`\s]+)`/g)) files.push(m[1] ?? "");
  }
  return found ? files : null;
}

/**
 * The file list of a card text: the scope of each Decided entry and the paths of its `## Files`
 * section, each as a scope that `scopeMatches` reads. Null when the card has neither, and then
 * it has no extra files.
 */
export function fileListOf(description: string): string[] | null {
  const decided = parseDecided(description);
  const scopes = decided.ok ? decided.value.map((d) => d.scope) : [];
  const files = filesSection(description);
  if (scopes.length === 0 && files === null) return null;
  return [...scopes, ...(files ?? [])].filter((s) => s !== "");
}

/**
 * The extra files of a change: each path of `touched` (a rename adds its old and its new
 * path) that no entry of `list` matches. `matches` is `scopeMatches`. A path of a card of
 * several repositories starts with its repo key, so an entry may name it with or without it.
 */
export function extraFilesOf(
  touched: readonly string[],
  list: readonly string[] | null,
  matches: (scope: string, file: string) => boolean,
  keys: readonly string[] = [],
): string[] {
  if (list === null) return [];
  const bare = (p: string): string[] => [
    p,
    ...keys.filter((k) => p.startsWith(`${k}/`)).map((k) => p.slice(k.length + 1)),
  ];
  const extra = [...new Set(touched)].filter(
    (p) => !bare(p).some((name) => list.some((scope) => matches(scope, name))),
  );
  return extra;
}

/** An extra file and the reason an Engineer gave for it; `reason` is empty when none was. */
export const ExtraFile = z.object({ path: z.string(), reason: z.string() });
export type ExtraFile = Readonly<z.infer<typeof ExtraFile>>;

/** The extra files a stored `review.call` event holds, with a reason and not protected. */
export function reasonedPaths(stored: unknown, keys: readonly string[]): string[] {
  const read = z.array(ExtraFile).safeParse(stored);
  if (!read.success) return [];
  return read.data
    .filter((e) => e.reason.trim() !== "" && !isProtected(e.path, keys))
    .map((e) => e.path);
}

/** The `Extra-file: <path> - <why>` lines of the commit messages; a later line wins. */
function extraReasonsOf(messages: readonly string[]): Map<string, string> {
  const reasons = new Map<string, string>();
  for (const message of messages) {
    for (const m of message.matchAll(/^Extra-file: (\S+) - (.*)$/gm)) {
      const reason = (m[2] ?? "").trim();
      if (reason !== "") reasons.set(m[1] ?? "", reason);
    }
  }
  return reasons;
}

/** Each extra file with the reason of its line, or with an empty reason when it has none. */
export function withReasons(
  extra: readonly string[],
  messages: readonly string[],
  keys: readonly string[] = [],
): ExtraFile[] {
  const reasons = extraReasonsOf(messages);
  return extra.map((path) => {
    const names = [
      path,
      ...keys.filter((k) => path.startsWith(`${k}/`)).map((k) => path.slice(k.length + 1)),
    ];
    const name = names.find((n) => reasons.has(n));
    return { path, reason: name === undefined ? "" : (reasons.get(name) ?? "") };
  });
}

const PROTECTED_WORDS: ReadonlySet<string> = new Set([
  "gate",
  "gates",
  "guard",
  "hook",
  "hooks",
  "permission",
  "permissions",
  "sandbox",
  "secret",
  "secrets",
  "credential",
  "credentials",
]);

const PROTECTED_FOLDERS = [
  ".github/",
  ".claude/",
  ".devd/",
  "lint/",
  "checks/",
  "terraform/",
  "src/verify/",
  "src/ship/",
];

const PROTECTED_NAMES: ReadonlySet<string> = new Set([
  "scope.ts",
  "package.json",
  "bunfig.toml",
  "biome.json",
  "tsconfig.json",
  "knip.json",
  ".dependency-cruiser.json",
  ".gitleaks.toml",
  "autonomy.md",
  "extra-files.ts",
  "test-run.sh",
]);

const PROTECTED_FILES: ReadonlySet<string> = new Set([
  "src/cli/verify.ts",
  "src/cli/review.ts",
  "src/cli/pmv.ts",
]);

function protectedPath(path: string): boolean {
  if (path.startsWith("test/") || path.includes("/test/")) return false;
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (path.split(/[/\-_.]/).some((part) => PROTECTED_WORDS.has(part.toLowerCase()))) return true;
  if (PROTECTED_FOLDERS.some((f) => path.startsWith(f))) return true;
  if (PROTECTED_NAMES.has(name) || /^(.*\.)?dockerfile(\..*)?$/i.test(name)) return true;
  if (name.startsWith(".env") || path.endsWith(".tf") || path.endsWith(".tfvars")) return true;
  return PROTECTED_FILES.has(path);
}

/**
 * True when a path is a safety check (gate, guard, hook, permission), a secret or a production
 * setting, by name. Such an extra file needs a Decided scope. A card of several repositories
 * passes its repo `keys`: a leading `<key>/` does not change the answer.
 */
export function isProtected(path: string, keys: readonly string[] = []): boolean {
  const key = keys.find((k) => path.startsWith(`${k}/`));
  return protectedPath(key === undefined ? path : path.slice(key.length + 1));
}

/**
 * The paths of `git diff --name-status -M -z`: every path of each entry, so a rename gives its
 * old and its new path.
 */
export function pathsOfNameStatus(out: string): string[] {
  const tokens = out.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i] ?? "";
    if (status === "") break;
    const count = /^[RC]/.test(status) ? 2 : 1;
    paths.push(...tokens.slice(i + 1, i + 1 + count).filter((p) => p !== ""));
    i += 1 + count;
  }
  return paths;
}
