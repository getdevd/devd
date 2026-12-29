import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Config } from "../core/config.ts";
import { JsonlFileLogger } from "../core/log.ts";
import { normalizeRepoPath, projectRepositories, repoLines } from "../core/repositories.ts";
import type { CliDeps } from "./deps.ts";
import type { PinnedSpecRepo } from "./review-spec-evidence.ts";
import { marked } from "./review-spec-slow.ts";

const PATH_PREFIXES = ["src/", "test/", "scripts/", "roles/"];

/** The one sentence that states what the name check proves. */
export const NAMES_LIMIT = "names are checked for existence only";

/** The time the name search may take, in ms (D6). */
const NAME_LIMIT_MS = 5000;

/** Words that make a line say it creates the name it holds. */
const CREATING = /\b(adds?|new|creates?|rename to|introduces?)\b/i;

/** One git command of the name check: its stdout, or null when it failed. `slow`: it ran out of time. */
export type NameRun = (
  args: readonly string[],
  limitMs: number,
) => Promise<{ readonly out: string | null; readonly slow: boolean; readonly err?: string }>;

/** What a name check needs of the CLI deps. */
export type NameDeps = Pick<CliDeps, "cwd" | "env" | "clock" | "git" | "out">;

/** A runner of git commands in `cwd` through the injected git runner. */
export function gitNameRun(
  deps: NameDeps,
  config: Config,
  home: string,
  cwd: string,
  pinned = false,
  fetches: Map<string, ReturnType<NameRun>> = new Map(),
): NameRun {
  const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
  const env = Object.fromEntries(
    Object.entries(deps.env).filter(
      (e): e is [string, string] => e[1] !== undefined && (!pinned || !e[0].startsWith("GIT_")),
    ),
  );
  const git = deps.git({ clock: deps.clock, logger, env });
  const once = async (args: readonly string[], limitMs: number) => {
    const r = await git({ cwd, args, timeoutMs: limitMs });
    if (!r.ok) return { out: null, slow: r.error.includes("timed out") };
    const code = r.value.exitCode;
    // Exit 1 is a valid "no match" for grep; for a fetch it is a failure.
    const done = code === 0 || (code === 1 && args[0] !== "fetch");
    const last = r.value.stderr.trim().split("\n").slice(-1)[0] ?? "";
    return { out: done ? r.value.stdout : null, slow: false, err: last };
  };
  // A fetch runs once for a checkout in a review round, however many parts of the card name it.
  return (args, limitMs) => {
    if (args[0] !== "fetch") return once(args, limitMs);
    const known = fetches.get(cwd) ?? once(args, limitMs);
    fetches.set(cwd, known);
    return known;
  };
}

/** The result of the name check. `skipped` holds the notice when the check did not run. */
export type NameCheck = {
  readonly found: string[];
  readonly missing: string[];
  readonly findings: string[];
  readonly skipped: string | null;
  /** The time the search took, in ms. */
  readonly ms: number;
  /** True when the repo has no default branch or could not be searched. */
  readonly unreadable?: boolean;
  /** True when `git fetch origin` failed or ran out of time, so the default branch may be behind origin. */
  readonly stale?: boolean;
};

type NameToken = {
  token: string;
  kind: "path" | "word" | "flag" | "key" | "pair";
  terms: string[];
};

const NAME_EXT = /\.(ts|tsx|js|json|md|sh|ya?ml|toml|sql|txt|lock)$/;
const CARD_KEYS = new Set(["pass:", "run:", "tools:"]);

/** The name of an identifier, a `table.column` pair or a call; null when the token is neither. */
function wordToken(token: string): NameToken | null {
  const pair = /^([A-Za-z][A-Za-z0-9_]+)\.([A-Za-z][A-Za-z0-9_]+)$/.exec(token);
  if (pair !== null) return { token, kind: "pair", terms: [pair[1] ?? "", pair[2] ?? ""] };
  const call = token.endsWith("()") ? token.slice(0, -2) : token;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(call)) return null;
  if (call === token && !/_|[a-z][A-Z]/.test(token)) return null;
  return { token, kind: "word", terms: [call] };
}

/** What a backticked token names, or null when it does not look like a name of the repo. */
function classify(raw: string): NameToken | null {
  const token = raw.trim();
  if (/[\s*<>{}$=|\\[\]"']/.test(token) || token.includes("://")) {
    const flag = /^--[a-z][a-z0-9-]*(?=\s|=|$)/.exec(token);
    return flag === null ? null : { token: flag[0], kind: "flag", terms: [flag[0]] };
  }
  if (
    PATH_PREFIXES.some((p) => token.startsWith(p)) ||
    /^[\w-]+\.(ts|tsx|sh)$/.test(token) ||
    /^\w[\w.-]*(\/[\w.-]+)+\.\w+$/.test(token)
  ) {
    return { token, kind: "path", terms: [] };
  }
  if (/^--[a-z][a-z0-9-]*$/.test(token)) return { token, kind: "flag", terms: [token] };
  if (/^[a-z][a-z0-9_]*:$/.test(token) && !CARD_KEYS.has(token)) {
    return { token, kind: "key", terms: [token] };
  }
  return NAME_EXT.test(token) || token.includes("/") ? null : wordToken(token);
}

/** The distance between two names, for the nearest-match list. */
function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(
        (row[j] ?? 0) + 1,
        (next[j - 1] ?? 0) + 1,
        (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    row = next;
  }
  return row[b.length] ?? 0;
}

function nearest(target: string, names: Iterable<string>): string[] {
  const t = target.toLowerCase();
  return [...new Set(names)]
    .filter((n) => n !== target)
    .map((n) => ({ n, d: editDistance(t, n.toLowerCase()) }))
    .sort((x, y) => x.d - y.d || x.n.localeCompare(y.n))
    .slice(0, 3)
    .map((x) => x.n);
}

/** True when a Decided or criterion line holds `token` and a word that creates it. */
function createsToken(text: string, token: string): boolean {
  return text
    .split("\n")
    .some((l) => /^\s*([DC]\d+\s*\||\d+\.)/.test(l) && l.includes(token) && CREATING.test(l));
}

function lineOf(text: string, token: string): string {
  const line = text.split("\n").find((l) => l.includes(token)) ?? "";
  const one = line.trim().replace(/\s+/g, " ");
  return one.length > 100 ? `${one.slice(0, 97)}...` : one;
}

/** The default branch ref of the repo at `cwd`; null when there is none, "slow" after the limit. */
async function defaultRef(run: NameRun, left: () => number): Promise<string | null | "slow"> {
  const first = await run(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], left());
  if (first.slow) return "slow";
  const head = first.out?.trim();
  const tries = [...(head ? [head] : []), "origin/main", "main", "origin/master", "master"];
  for (const ref of tries) {
    const known = await run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], left());
    if (known.slow) return "slow";
    if (known.out?.trim()) return ref;
  }
  return null;
}

/**
 * Fetches origin, because remote-tracking refs move only on a fetch (it changes no file of the
 * working tree). Null when it passed; else the flag of the failure: a repo with no default branch
 * at all is unreadable, any other failure leaves the default branch possibly behind origin.
 */
async function refreshFailure(
  run: NameRun,
  left: () => number,
): Promise<{ unreadable: true } | { stale: true } | null> {
  const fetched = await run(["fetch", "origin"], left());
  if (fetched.out !== null) return null;
  const known = fetched.slow ? "slow" : await defaultRef(run, left);
  return known === null ? { unreadable: true } : { stale: true };
}

/** The files of the grep output that hold each matched term. */
function grepHits(out: string): Map<string, Set<string>> {
  const hits = new Map<string, Set<string>>();
  for (const line of out.split("\n")) {
    const i = line.indexOf("\0");
    if (i <= 0) continue;
    const match = line.slice(i + 1);
    const set = hits.get(match) ?? new Set<string>();
    set.add(line.slice(0, i));
    hits.set(match, set);
  }
  return hits;
}

/** What the git passes found in the default branch. */
type Repo = {
  readonly files: string[];
  readonly hits: Map<string, Set<string>>;
  readonly near: Set<string>;
};

/** The distinct tokens of the card that look like names of the repo. */
function tokensOf(text: string): NameToken[] {
  const prose = text.replace(/^```[\s\S]*?^```/gm, "");
  const seen = new Set<string>();
  const tokens: NameToken[] = [];
  for (const m of prose.matchAll(/`([^`\n]+)`/g)) {
    const t = classify(m[1] ?? "");
    if (t !== null && !seen.has(t.token)) {
      seen.add(t.token);
      tokens.push(t);
    }
  }
  return tokens;
}

/** True when the token names something in the repo. */
function exists(t: NameToken, repo: Repo): boolean {
  if (t.kind === "path") {
    const dir = t.token.endsWith("/") ? t.token : `${t.token}/`;
    const bare = !t.token.includes("/");
    return repo.files.some(
      (f) => f === t.token || f.startsWith(dir) || (bare && f.endsWith(`/${t.token}`)),
    );
  }
  if (t.kind === "pair") {
    const [a, b] = t.terms;
    const table = repo.hits.get(a ?? "");
    return [...(repo.hits.get(b ?? "") ?? [])].some((f) => table?.has(f));
  }
  return repo.hits.has(t.terms[0] ?? "");
}

/** The start of the token's name, used to find the nearest names. */
function stemOf(t: NameToken): string[] {
  if (t.kind === "path") return [];
  const stem = (t.terms[t.kind === "pair" ? 1 : 0] ?? "").replace(/[^A-Za-z0-9_]/g, "").slice(0, 4);
  return stem.length >= 3 ? [stem] : [];
}

/** The `NameCheck.skipped` text. */
function skipText(limitMs: number): string {
  return `devd review spec: name check skipped: the search took more than ${limitMs / 1000} s\n`;
}

/** One finding line for a missing name. */
function findingOf(t: NameToken, text: string, repo: Repo, where: string): string {
  const pool =
    t.kind === "path"
      ? repo.files.map((f) => (t.token.includes("/") ? f : basename(f)))
      : [...repo.near].map((n) => (t.kind === "pair" ? `${t.terms[0]}.${n}` : n));
  const close = nearest(t.token.replace(/\(\)$/, ""), pool);
  const hint = close.length === 0 ? "none" : close.map((n) => `\`${n}\``).join(", ");
  return marked(
    `- [high] FAIL: \`${t.token}\` (line: "${lineOf(text, t.token)}") is not found in the default branch${where}. Nearest names: ${hint}. Fix the name, or say on a Decided or criterion line that the card adds it. (${NAMES_LIMIT})`,
  );
}

/** The file list and the term hits of the default branch; null after a failure, "slow" after the limit. */
async function search(
  run: NameRun,
  ref: string,
  tokens: readonly NameToken[],
  left: () => number,
): Promise<Repo | "slow" | null> {
  const listing = await run(["ls-tree", "-r", "--name-only", ref], left());
  if (listing.out === null) return listing.slow ? "slow" : null;
  const files = listing.out.split("\n").filter((l) => l !== "");
  const terms = [...new Set(tokens.flatMap((t) => t.terms))];
  if (terms.length === 0) return { files, hits: new Map(), near: new Set() };
  const args = ["grep", "-I", "-o", "-w", "-F", "--null", "--no-color"];
  for (const t of terms) args.push("-e", t);
  const found = await run([...args, ref], left());
  if (found.out === null) return found.slow ? "slow" : null;
  return { files, hits: grepHits(found.out), near: new Set() };
}

/** Adds to `repo.near` the names of the branch that share the start of a missing name. */
async function addNear(
  run: NameRun,
  ref: string,
  stems: readonly string[],
  repo: Repo,
  left: () => number,
): Promise<boolean> {
  if (stems.length === 0) return false;
  const args = ["grep", "-h", "-I", "-o", "-i", "-E", "--no-color"];
  for (const x of stems) args.push("-e", `[A-Za-z0-9_-]*${x}[A-Za-z0-9_-]*`);
  const found = await run([...args, ref], left());
  for (const w of found.out?.split("\n") ?? []) if (w !== "") repo.near.add(w);
  return found.slow;
}

/**
 * Looks up each name that the card cites as existing on the repo's default branch: one
 * `git ls-tree` and one `git grep` pass. A name is `found` or `missing`; a missing one that a
 * Decided or criterion line creates is not a finding. A repo with no default branch is not
 * checked. A search that runs out of time skips the check and says so in `skipped`.
 */
export async function nameCheck(
  text: string,
  run: NameRun,
  limitMs: number = NAME_LIMIT_MS,
  repoName?: string,
  pinnedRef?: string,
): Promise<NameCheck> {
  const where = repoName === undefined ? "" : ` of \`${repoName}\``;
  const began = performance.now();
  const none: NameCheck = { found: [], missing: [], findings: [], skipped: null, ms: 0 };
  const tokens = tokensOf(text);
  if (tokens.length === 0) return none;
  const left = () => Math.max(1, Math.floor(limitMs - (performance.now() - began)));
  const refused = pinnedRef === undefined ? await refreshFailure(run, left) : null;
  if (refused !== null) return { ...none, ...refused };
  const ref = pinnedRef ?? (await defaultRef(run, left));
  if (ref === "slow") return { ...none, skipped: skipText(limitMs) };
  if (ref === null) return { ...none, unreadable: true };
  const repo = await search(run, ref, tokens, left);
  if (repo === null) return { ...none, unreadable: true };
  if (repo === "slow") return { ...none, skipped: skipText(limitMs) };
  const absent = tokens.filter((t) => !exists(t, repo) && !createsToken(text, t.token));
  const stems = [...new Set(absent.flatMap(stemOf))];
  if (await addNear(run, ref, stems, repo, left)) return { ...none, skipped: skipText(limitMs) };
  const missing = tokens.filter((t) => !exists(t, repo));
  return {
    found: tokens.filter((t) => exists(t, repo)).map((t) => t.token),
    missing: missing.map((t) => t.token),
    findings: absent.map((t) => findingOf(t, text, repo, where)),
    skipped: null,
    ms: performance.now() - began,
  };
}

/** One part of the card text and the repo keys it names; no keys: the project's repo. */
type Part = { readonly text: string; readonly keys: readonly string[] };

/** The card text cut into its criteria and the rest; a criterion's `repo:` line wins over the card's `Repo:` lines. */
function partsOf(text: string): Part[] {
  const cardKeys = repoLines(text);
  const parts: { lines: string[]; criterion: boolean }[] = [{ lines: [], criterion: false }];
  for (const line of text.split("\n")) {
    const starts = /^\s*\d+\.\s/.test(line);
    const last = parts[parts.length - 1];
    if (starts || /^#{1,6}\s/.test(line) || last === undefined) {
      parts.push({ lines: [line], criterion: starts });
    } else last.lines.push(line);
  }
  return parts.map((p) => {
    const block = p.lines.join("\n");
    const own = p.criterion ? /^[ \t]*repo:[ \t]*`?([\w-]+)`?[ \t]*$/m.exec(block)?.[1] : undefined;
    return { text: block, keys: own === undefined ? cardKeys : [own] };
  });
}

/** The checkout folder of a repo key of the project (or of any project); null when none is named. */
export function repoPath(
  config: Config,
  project: string | undefined,
  key: string,
  deps: NameDeps,
): string | null {
  const entries = Object.entries(config.projects ?? {});
  const ordered = [
    ...entries.filter(([n]) => n === project),
    ...entries.filter(([n]) => n !== project),
  ];
  for (const [name, p] of ordered) {
    const path = p.repos?.[key]?.path ?? (name === key ? p.repo : undefined);
    if (path === undefined) continue;
    return normalizeRepoPath(path, deps.env.HOME ?? homedir());
  }
  return null;
}

/** The text of the parts that name the same repos, by the repos' keys. */
function groupsOf(text: string): Map<string, { keys: readonly string[]; text: string }> {
  const groups = new Map<string, { keys: readonly string[]; text: string }>();
  for (const part of partsOf(text)) {
    const id = part.keys.join("\n");
    const g = groups.get(id);
    groups.set(id, { keys: part.keys, text: `${g?.text ?? ""}${part.text}\n` });
  }
  return groups;
}

export function unboundSpecRepo(
  text: string,
  known: { readonly has: (key: string) => boolean },
): string | undefined {
  return [...groupsOf(text).values()].flatMap(({ keys }) => keys).find((key) => !known.has(key));
}

type PinnedNames = {
  readonly primary: PinnedSpecRepo;
  readonly named: ReadonlyMap<string, PinnedSpecRepo>;
};

const NOT_READABLE = (keys: readonly string[]) =>
  marked(
    `- [high] FAIL: repo not readable: ${keys.map((k) => `\`${k}\``).join(", ")}. The names of the card in ${keys.length === 1 ? "that repo" : "those repos"} were not checked. Fix the \`Repo:\` line or the repo's path in the project config. (${NAMES_LIMIT})`,
  );

const STALE = (checkouts: readonly string[]) =>
  marked(
    `- [high] FAIL: could not fetch origin for the checkout ${checkouts.map((k) => `\`${k}\``).join(", ")}: its default branch may be behind origin, so the names of the card were not checked. Fix the checkout's access to origin and run the review again. (${NAMES_LIMIT})`,
  );

/** The check of one part of the card in the repos its keys name; a name is missing only when no repo holds it. */
async function namedRepos(
  deps: CliDeps,
  config: Config,
  home: string,
  project: string | undefined,
  keys: readonly string[],
  part: string,
  pinned?: PinnedNames,
  fetches?: Map<string, ReturnType<NameRun>>,
): Promise<{ result: NameCheck | null; unreadable: string[]; stale: string[] }> {
  const each: NameCheck[] = [];
  const unreadable: string[] = [];
  const stale: string[] = [];
  for (const key of keys) {
    const binding = pinned?.named.get(key);
    const path = pinned === undefined ? repoPath(config, project, key, deps) : binding?.repo;
    const run =
      path == null ? null : gitNameRun(deps, config, home, path, binding !== undefined, fetches);
    const r =
      run === null
        ? null
        : await nameCheck(part, run, NAME_LIMIT_MS, keys.join(", "), binding?.headCommit);
    if (r === null || r.unreadable === true) unreadable.push(key);
    else if (r.stale === true) stale.push(path ?? key);
    else each.push(r);
  }
  const [first] = each;
  if (first === undefined) return { result: null, unreadable, stale };
  const missing = first.missing.filter((m) => each.every((r) => r.missing.includes(m)));
  const result = {
    ...first,
    found: [...new Set(each.flatMap((r) => r.found))],
    missing,
    findings: first.findings.filter((f) => missing.some((m) => f.includes(`\`${m}\``))),
  };
  return { result, unreadable, stale };
}

/** The findings of the repos that could not be checked; null when every repo was checked. */
function unchecked(unreadable: ReadonlySet<string>, stale: ReadonlySet<string>): string[] | null {
  if (unreadable.size === 0 && stale.size === 0) return null;
  return [
    ...(unreadable.size > 0 ? [NOT_READABLE([...unreadable])] : []),
    ...(stale.size > 0 ? [STALE([...stale])] : []),
  ];
}

/** The repo keys a group reads: the named ones, else the project's own checkouts when known. */
function repoKeys(
  config: Config,
  named: readonly string[],
  pinned: PinnedNames | undefined,
  project: string | undefined,
): readonly string[] {
  if (named.length > 0 || pinned !== undefined || project === undefined) return named;
  return projectRepositories(config, project).map((r) => r.key ?? project);
}

/**
 * The names check of a review round: each name is looked up in the repo the card names (a
 * criterion's `repo:` line, else the card's `Repo:` line), else in the project's repo. A named
 * repo that cannot be read gives one "repo not readable" finding for the card. Prints the
 * notice of a skipped check.
 */
export async function checkedNames(
  deps: CliDeps,
  config: Config,
  home: string,
  text: string,
  project?: string,
  pinned?: PinnedNames,
): Promise<NameCheck> {
  const results: NameCheck[] = [];
  const unreadable = new Set<string>();
  const stale = new Set<string>();
  const fetches = new Map<string, ReturnType<NameRun>>();
  for (const { keys: named, text: part } of groupsOf(text).values()) {
    // A card with no `Repo:` line is read in the project's configured checkouts, never in the
    // caller's folder, when the project is known.
    const keys = repoKeys(config, named, pinned, project);
    if (keys.length === 0) {
      const run = gitNameRun(
        deps,
        config,
        home,
        pinned?.primary.repo ?? deps.cwd,
        pinned !== undefined,
        fetches,
      );
      const r = await nameCheck(part, run, NAME_LIMIT_MS, undefined, pinned?.primary.headCommit);
      if (r.stale === true) stale.add(pinned?.primary.repo ?? deps.cwd);
      else results.push(r);
      continue;
    }
    const read = await namedRepos(deps, config, home, project, keys, part, pinned, fetches);
    for (const key of read.unreadable) unreadable.add(key);
    for (const key of read.stale) stale.add(key);
    if (read.result !== null) results.push(read.result);
  }
  const skipped = results.find((r) => r.skipped !== null)?.skipped ?? null;
  if (skipped !== null) deps.err(skipped);
  return {
    found: [...new Set(results.flatMap((r) => r.found))],
    missing: [...new Set(results.flatMap((r) => r.missing))],
    findings: unchecked(unreadable, stale) ?? results.flatMap((r) => r.findings),
    skipped,
    ms: results.reduce((a, r) => a + r.ms, 0),
  };
}

/** The reply with the name findings added; a PASS verdict line becomes FAIL. */
export function withNameFindings(message: string, names: NameCheck): string {
  if (names.findings.length === 0) return message;
  const lines = message.split("\n");
  const at = lines.findIndex((l) => l.trim() !== "");
  if (at >= 0 && lines[at] === "VERDICT: PASS") lines[at] = "VERDICT: FAIL";
  return `${lines.join("\n").trimEnd()}\n${names.findings.join("\n")}\nNote: ${NAMES_LIMIT}.`;
}

/** The prompt line with the checked names. */
export function namesLine(names: NameCheck, pinned = false): string {
  const list = (a: readonly string[]) => (a.length === 0 ? "none" : a.join(", "));
  const source = pinned ? "the authorized commits" : "the default branch";
  return `Names the card cites, searched in ${source} by code (${NAMES_LIMIT}): found: ${list(names.found)}. not found: ${list(names.missing)}.`;
}
