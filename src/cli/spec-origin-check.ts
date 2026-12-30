import { homedir } from "node:os";
import type { Config } from "../core/config.ts";
import {
  cardEdit,
  configCommand,
  type Refusal,
  type Remedy,
  typedRefusal,
} from "../core/refusal.ts";
import { projectRepositories, repoLines } from "../core/repositories.ts";
import { gitNameRun, type NameDeps, type NameRun, repoPath } from "./review-spec-names.ts";

const FETCH_MS = 20_000;
const GIT_MS = 10_000;
const TRIES = 3;
/** The end of a failure after every try; a literal, so that a grep of the built file finds it. */
const GIVE_UP = "not readable after 3 tries";
const RETRY_MS = 200;

/** The text under the `Where the code is` heading, up to the next heading; "" when none. */
function codeSection(text: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^#{1,6}\s*where the code is\b/i.test(l));
  if (start < 0) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^#{1,6}\s/.test(l));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n");
}

/** A name that ends in a dot and a plain extension, such as `.toml` or `.example`. */
const PATH_EXT = /\.[A-Za-z][A-Za-z0-9]*$/;

/** The ending of a name, such as `.ts`; null when it has none. */
function endingOf(name: string): string | null {
  return PATH_EXT.exec(name)?.[0] ?? null;
}

/** The endings of the files in the trees: what a dotted name must match to count as a file. */
function endingsOf(trees: readonly (readonly string[] | null)[]): Set<string> {
  const endings = new Set<string>();
  for (const tree of trees)
    for (const f of tree ?? []) {
      const e = endingOf(f.slice(f.lastIndexOf("/") + 1));
      if (e !== null) endings.add(e);
    }
  return endings;
}

/**
 * True when a backticked span names a file or folder of a repo. A name with a slash is one. A
 * dotted name with no slash is one only when `endings` is unknown (null) or holds its ending.
 */
function isPath(span: string, endings: ReadonlySet<string> | null): boolean {
  if (/[\s*<>{}$=|\\[\]"'()]/.test(span) || span.includes("://") || span.startsWith("-"))
    return false;
  if (span.includes("/")) return true;
  const ending = endingOf(span);
  return ending !== null && (endings === null || endings.has(ending));
}

/** A quoted value of the section and the cited files it must occur in. */
type Citation = { readonly value: string; readonly paths: readonly string[] };

type Item = { readonly path: boolean; readonly text: string };

/** The backticked spans of one line, in order: a file or folder by its shape and ending, else a value. */
function rowOf(line: string, endings: ReadonlySet<string> | null): Item[] {
  const items: Item[] = [];
  for (const m of line.matchAll(/`([^`\n]+)`/g)) {
    const span = (m[1] ?? "").trim();
    // The slash test reads the span before its prefix goes, so `./gone.event:12` stays a file.
    const named = span.replace(/:\d+(-\d+)?$/, "");
    const bare = named.replace(/^(?:~?\/|\.\/)/, "");
    if (isPath(named, endings)) items.push({ path: true, text: bare.replace(/\/$/, "") });
    else if (span.length >= 2 && !/[\s<>{}*]/.test(span))
      items.push({ path: false, text: span.replace(/\(\)$/, "") });
  }
  return items;
}

/** The files a value belongs to: the nearest file before it on its line, else the first after it. */
function ownersOf(row: readonly Item[], at: number): string[] {
  const owner = row.slice(0, at).findLast((i) => i.path) ?? row.slice(at).find((i) => i.path);
  return owner === undefined ? [] : [owner.text];
}

/**
 * The cited files of the `Where the code is` section, and its quoted values. A value belongs to the file cited next to
 * it on its line, else to the files of the nearest line above that cites any, else to every
 * file of the section.
 */
function citedItems(
  text: string,
  endings: ReadonlySet<string> | null = null,
): { paths: string[]; citations: Citation[] } {
  const rows = codeSection(text)
    .split("\n")
    .map((l) => rowOf(l, endings));
  const all = [...new Set(rows.flatMap((r) => r.filter((i) => i.path).map((i) => i.text)))];
  let above: string[] = [];
  const citations: Citation[] = [];
  for (const row of rows) {
    row.forEach((item, at) => {
      if (item.path) return;
      const own = ownersOf(row, at);
      citations.push({
        value: item.text,
        paths: own.length > 0 ? own : above.length > 0 ? above : all,
      });
    });
    const here = row.filter((i) => i.path).map((i) => i.text);
    if (here.length > 0) above = here;
  }
  return { paths: all, citations };
}

export type Snapshot = {
  readonly key: string;
  readonly path: string;
  readonly run: NameRun;
  readonly sha: string;
};

/** The failure text of a git step: why it ended, and whether it timed out. */
function stepFailed(
  key: string,
  path: string,
  cmd: string,
  r: { slow: boolean; err?: string },
): string {
  const why = r.slow ? "did not finish" : "failed";
  const tail = r.slow ? " (timed out)" : r.err ? `: ${r.err}` : "";
  return `fetch failed for repo \`${key}\`: ${cmd} ${why} in ${path}${tail}`;
}

/**
 * Reads the remote HEAD of the repo at `path` and fetches that commit by its id, with no
 * destination ref and no `FETCH_HEAD`, so a call never writes or deletes a ref that another call
 * could meet while `git fetch` lists the refs of the clone. Since Git 2.56 a fetch can end before
 * the commit of a parallel fetch is readable, so the commit is read back and the try is repeated:
 * three tries, 200 ms apart, each with its own runner, since a runner keeps its first fetch. A
 * timeout is not retried. The snapshot, or why it failed.
 */
export async function fetched(
  deps: NameDeps,
  config: Config,
  home: string,
  key: string,
  path: string,
): Promise<Snapshot | string> {
  const head = await gitNameRun(
    deps,
    config,
    home,
    path,
  )(["ls-remote", "origin", "HEAD"], FETCH_MS);
  if (head.out === null) return stepFailed(key, path, "git ls-remote origin HEAD", head);
  const sha = /^\s*([0-9a-f]{40,64})(?:\s|$)/.exec(head.out)?.[1];
  if (sha === undefined)
    return `fetch failed for repo \`${key}\`: origin of ${path} has no default branch`;
  let last = "";
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    if (attempt > 1) await deps.clock.sleep(RETRY_MS);
    const run = gitNameRun(deps, config, home, path);
    const pull = await run(
      ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", sha],
      FETCH_MS,
    );
    last = stepFailed(key, path, "git fetch origin", pull);
    if (pull.out === null && pull.slow) return last;
    if (pull.out === null) continue;
    const kind = await run(["cat-file", "-t", sha], GIT_MS);
    if (kind.slow) return stepFailed(key, path, "git cat-file", kind);
    if (kind.out === "commit\n") return { key, path, run, sha };
    last = stepFailed(key, path, "git fetch origin", {
      slow: false,
      err: `commit ${sha.slice(0, 8)} is not readable`,
    });
  }
  return `${last}; ${GIVE_UP}`;
}

async function treeOf(snap: Snapshot): Promise<string[] | null> {
  const r = await snap.run(["ls-tree", "-r", "--name-only", snap.sha], GIT_MS);
  return r.out === null ? null : r.out.split("\n").filter((l) => l !== "");
}

/**
 * With no Repo line: the project's own checkouts, never the caller's folder when a project is
 * known.
 */
function ownTargets(
  deps: NameDeps,
  config: Config,
  project: string | undefined,
): { key: string; path: string }[] {
  const own =
    project === undefined ? [] : projectRepositories(config, project, deps.env.HOME ?? homedir());
  if (project !== undefined && own.length > 0)
    return own.map((r) => ({ key: r.key ?? project, path: r.path }));
  return [{ key: project ?? "this repo", path: deps.cwd }];
}

/** The repos the card names, each with its checkout folder; or why one is refused. */
export function targetsOf(
  deps: NameDeps,
  config: Config,
  text: string,
  project: string | undefined,
): { key: string; path: string }[] | string {
  const settings = project === undefined ? undefined : config.projects?.[project];
  const targets: { key: string; path: string }[] = [];
  for (const key of repoLines(text)) {
    const mine = project === undefined || key === project || settings?.repos?.[key] !== undefined;
    const path = mine ? repoPath(config, project, key, deps) : null;
    if (path === null)
      return `repo \`${key}\` is not a repo of ${project === undefined ? "the project" : `project ${project}`}`;
    targets.push({ key, path });
  }
  return targets.length > 0 ? targets : ownTargets(deps, config, project);
}

type Held = { readonly s: Snapshot; readonly p: string };

/** True when one of the files holds the value at origin. */
async function anyHolds(files: readonly Held[], value: string): Promise<boolean> {
  for (const { s, p } of files) {
    const hit = await s.run(
      ["grep", "-l", "-F", "-e", value, s.sha, "--", `:(literal)${p}`],
      GIT_MS,
    );
    if ((hit.out ?? "").trim() !== "") return true;
  }
  return false;
}

/** The problem line of one value, or null when origin holds it. */
async function valueProblem(c: Citation, present: readonly Held[]): Promise<string | null> {
  // A value that no file of the section can hold is unchecked: the card must cite one.
  if (c.paths.length === 0)
    return `value \`${c.value}\` is quoted, but the section cites no file that could hold it; cite the file beside it`;
  const files = present.filter((h) => c.paths.includes(h.p));
  // A cited file that origin lacks is reported on its own.
  if (files.length === 0 || (await anyHolds(files, c.value))) return null;
  const named = [...new Set(files.map((h) => `\`${h.p}\``))].join(", ");
  return `value \`${c.value}\` is not in ${named} at origin`;
}

/** The values that none of their cited files hold at origin, as problem lines. */
async function missingValues(
  citations: readonly Citation[],
  present: readonly Held[],
): Promise<string[]> {
  const problems: string[] = [];
  for (const c of citations) {
    const problem = await valueProblem(c, present);
    if (problem !== null) problems.push(problem);
  }
  return problems;
}

/** The exact edit that clears a missing file: name the repo that holds it, or drop the file. */
function remedy(file: string, snaps: readonly Snapshot[], project: string | undefined): string {
  const keys = snaps.map((s) => s.key);
  const repo = keys.length > 1 ? `add \`Repo: <key>\` (${keys.join(", ")}) or ` : "";
  const setting =
    project === undefined ? "" : `, or correct the repo setting of project ${project}`;
  return `${repo}remove \`${file}\` from the card${setting}`;
}

/** What the origin check needs of its caller: the review command and the tick both give it. */
export type OriginDeps = NameDeps;

/** What the origin check found: the refusal (null when none), its remedy, and what it read. */
export type OriginResult = {
  readonly refusal: Refusal | null;
  /** One `origin check: <key> <path> <commit>` line for each repo read. */
  readonly lines: readonly string[];
};

/** The causes of an origin refusal: which of the four checks failed. */
type OriginCode = "bad-repo-line" | "fetch-failed" | "tree-unreadable" | "card-mismatch";

const ORIGIN_VALID: Readonly<Record<OriginCode, string>> = {
  "bad-repo-line": "a `Repo:` line that names a repo of the card's project",
  "fetch-failed": "a repo checkout that devd can fetch from origin",
  "tree-unreadable": "a repo checkout whose origin default branch devd can read",
  "card-mismatch": "a card whose cited files and values are in the origin default branch",
};

function refused(
  code: OriginCode,
  detail: string,
  remedy: Remedy,
  lines: readonly string[],
): OriginResult {
  const next = "text" in remedy ? remedy.text : "fix the card";
  return {
    refusal: typedRefusal(code, "spec-review.origin", remedy, detail, ORIGIN_VALID[code], next),
    lines,
  };
}

/** The setting that a repo problem is fixed in, as the command a TL runs. */
function repoCommand(
  config: Config,
  project: string | undefined,
  key: string,
  path: string,
): string {
  const entry = project === undefined ? undefined : config.projects?.[project];
  const here = `<absolute path of the ${key} checkout> (now ${path})`;
  // A checkout of a `repos` map is set by replacing the map; a single `repo` is set by itself.
  if (project !== undefined && entry?.repos?.[key] !== undefined) {
    const map = Object.fromEntries(
      Object.entries(entry.repos).map(([name, value]) => [
        name,
        name === key ? { ...value, path: `<absolute path of the ${key} checkout>` } : value,
      ]),
    );
    return `devd config set projects.${project}.repos '${JSON.stringify(map)}' (the ${key} path is now ${path})`;
  }
  const setting = project === undefined ? "projects.<project>.repo" : `projects.${project}.repo`;
  return `devd config set ${setting} ${here}`;
}

/**
 * The origin check, with what it read: the refusal of a card whose named repo cannot be fetched
 * or does not hold what its `Where the code is` section cites, read from the origin default
 * branch. Code only: no model runs. The lines name each checkout and commit that was read.
 */
export async function originCheck(
  deps: OriginDeps,
  config: Config,
  home: string,
  text: string,
  project: string | undefined,
): Promise<OriginResult> {
  const cites = citedItems(text);
  if (repoLines(text).length === 0 && cites.paths.length + cites.citations.length === 0)
    return { refusal: null, lines: [] };
  const targets = targetsOf(deps, config, text, project);
  if (typeof targets === "string")
    return refused(
      "bad-repo-line",
      targets,
      cardEdit(`change the \`Repo:\` line to a repo of ${project ?? "the project"}`),
      [],
    );
  const snaps: Snapshot[] = [];
  const lines: string[] = [];
  for (const t of targets) {
    const snap = await fetched(deps, config, home, t.key, t.path);
    if (typeof snap === "string")
      return refused(
        "fetch-failed",
        snap,
        configCommand(repoCommand(config, project, t.key, t.path)),
        lines,
      );
    snaps.push(snap);
    lines.push(`origin check: ${snap.key} ${snap.path} ${snap.sha.slice(0, 8)}`);
  }
  const trees = await Promise.all(snaps.map(treeOf));
  if (trees.some((t) => t === null))
    return refused(
      "tree-unreadable",
      "fetch failed: the origin tree could not be read",
      configCommand(
        repoCommand(config, project, targets[0]?.key ?? "repo", targets[0]?.path ?? ""),
      ),
      lines,
    );
  const { paths, citations } = citedItems(text, endingsOf(trees));
  const where = snaps.map((s) => `\`${s.key}\``).join(", ");
  const problems: string[] = [];
  const missing: string[] = [];
  const present: Held[] = [];
  for (const p of paths) {
    const at = snaps.flatMap((s, i) =>
      (trees[i] ?? []).some((f) => f === p || f.startsWith(`${p}/`)) ? [{ s, p }] : [],
    );
    if (at.length === 0) {
      problems.push(
        `file \`${p}\` is not in the origin default branch of ${where}: ${remedy(p, snaps, project)}`,
      );
      missing.push(p);
    }
    present.push(...at);
  }
  const values = await missingValues(citations, present);
  problems.push(...values);
  if (problems.length === 0) return { refusal: null, lines };
  const keys = snaps.map((s) => s.key).join(" or ");
  // The remedy is stored in a blocker: it names the missing files and never a cited value.
  const named = missing.map((p) => `\`${p}\``);
  const what =
    named.length === 0
      ? "the cited values that origin lacks"
      : `${named.join(", ")} and any cited value that origin lacks`;
  return refused(
    "card-mismatch",
    `the card does not match origin:\n${problems.map((x) => `- ${x}`).join("\n")}`,
    cardEdit(
      `add \`Repo: <key>\` (one of ${keys}) for the repo that holds it, or remove ${what} from the card`,
    ),
    lines,
  );
}

/**
 * `originCheck` for a command: prints each `origin check:` line, on a pass and on a refusal, and
 * returns the refusal text, or null when the card is fine or cites nothing.
 */
export async function originRefusal(
  deps: OriginDeps,
  config: Config,
  home: string,
  text: string,
  project: string | undefined,
): Promise<Refusal | null> {
  const result = await originCheck(deps, config, home, text, project);
  for (const line of result.lines) deps.out(`${line}\n`);
  return result.refusal;
}
