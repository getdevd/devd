import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { describeConfigError, loadRepoConfig, repoConfigPath } from "../../core/config.ts";
import { pathsOfNameStatus } from "../../core/extra-files.ts";
import { assertNever, err, ok, type Result } from "../../core/result.ts";
import { describeRunError, type RunDeps, run } from "../../core/run.ts";

/** Above this, a changed file's text is left out of the prompt; the diff still shows it. */
const FILE_LIMIT = 64 * 1024;
/** Total text of changed files inlined in one prompt. */
const CODE_LIMIT = 512 * 1024;
/** A diff larger than this is refused: a cut diff could hide the defect. */
const DIFF_LIMIT = 1024 * 1024;

/** The change under review: HEAD against the merge base with the base ref. */
export type Change = {
  readonly baseCommit: string;
  /** The commit HEAD named when the read started. Every later read uses this sha. */
  readonly headCommit: string;
  readonly headTree: string;
  readonly diff: string;
  /** Changed files that exist at HEAD, with their full text at HEAD. */
  readonly files: readonly { readonly path: string; readonly text: string }[];
  /** Changed files left out of `files`, with the reason. */
  readonly omitted: readonly string[];
  /** Every changed file that exists at HEAD, inlined or not, in diff order. */
  readonly paths?: readonly string[];
  /** Set when the round is a delta review. Then `files` and `omitted` are filled by `inlineDelta`. */
  readonly delta?: Delta | null;
  /**
   * Every path the whole branch touches, base to HEAD, in a delta review too; a rename lists its
   * old and its new path. Unset when the reader did not fill it: the paths of `diff` count then.
   */
  readonly touched?: readonly string[];
  /** The commit messages of the branch, oldest first. Unset: none. */
  readonly messages?: readonly string[];
  /** Why a round that had a delta base is a full review. */
  readonly deltaFallback?: string;
  /**
   * Set for a card of several repositories: each repo's own ids, in position order. Then
   * `baseCommit` and `headTree` are the digests of these, and every path starts `<key>/`.
   */
  readonly parts?: readonly PartIds[];
};

/** One repo of a card of several repositories: its configured key and its worktree. */
export type ChangePart = { readonly key: string; readonly repo: string };

/** The ids of one repo's change. */
export type PartIds = ChangePart & {
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly headTree: string;
  /** The repo landed and its worktree still holds the landed tree: `baseCommit` is the landing's. */
  readonly landed: boolean;
};

/** A merged landing of one repo of a card: the tree it landed and the base it landed from. */
export type PartLanding = {
  readonly repo_key: string;
  readonly head_tree: string;
  readonly base_commit: string;
};

/** The review key of a card of several repositories: the digests of its parts' ids. */
export type ReviewKey = {
  readonly baseCommit: string;
  readonly headTree: string;
  readonly parts: readonly PartIds[];
};

/** The sha1 hex of the lines `<key> <id>\n`, in the given order. */
export function partsDigest(lines: readonly (readonly [key: string, id: string])[]): string {
  const hash = createHash("sha1");
  for (const [key, id] of lines) hash.update(`${key} ${id}\n`);
  return hash.digest("hex");
}

/** The change since the delta base: a tree the card's earlier round at this base reviewed. */
export type Delta = {
  /** The tree id the delta starts from. */
  readonly base: string;
  /** `git diff -U0` from `base` to the head tree. Empty when the tree did not change. */
  readonly diff: string;
  /** Paths the delta touches, by their `b/` name. */
  readonly paths: readonly string[];
  /** Per path, the new-side lines the delta adds, or the lines at a pure deletion. */
  readonly lines: ReadonlyMap<string, ReadonlySet<number>>;
};

export type ChangeError =
  | { readonly kind: "git-failed"; readonly command: string; readonly detail: string }
  | { readonly kind: "repo-config"; readonly detail: string }
  | { readonly kind: "too-large"; readonly bytes: number }
  | { readonly kind: "empty" };

export function describeChangeError(error: ChangeError): string {
  switch (error.kind) {
    case "git-failed":
      return `git ${error.command} failed: ${error.detail}`;
    case "repo-config":
      return error.detail;
    case "too-large":
      return `the diff is over ${DIFF_LIMIT} bytes; split the change before review`;
    case "empty":
      return "HEAD has no commit beyond the merge base; commit the change before review";
    default:
      return assertNever(error);
  }
}

async function git(
  repo: string,
  args: readonly string[],
  deps: RunDeps,
): Promise<Result<{ stdout: string; truncated: boolean }, ChangeError>> {
  const command = args[0] ?? "";
  const res = await run(
    {
      cmd: "git",
      args: ["-C", repo, ...args],
      purpose: `review: git ${command}`,
      timeoutMs: 60_000,
      maxOutputBytes: DIFF_LIMIT,
    },
    deps,
  );
  if (!res.ok) return err({ kind: "git-failed", command, detail: describeRunError(res.error) });
  const out = res.value;
  if (out.exitCode !== 0) {
    const detail = out.timedOut ? "timed out" : out.stderr.trim() || `exit ${out.exitCode}`;
    return err({ kind: "git-failed", command, detail });
  }
  return ok({ stdout: out.stdout, truncated: out.truncated });
}

/**
 * The ref the change is measured from, chosen as `devd verify` chooses its base so both
 * results share a key: the default branch (`branch`, else the repo config's
 * default_branch, else main), as origin's remote-tracking branch when there is one.
 */
async function baseRef(
  repo: string,
  branch: string | undefined,
  deps: RunDeps,
): Promise<Result<string, ChangeError>> {
  let name = branch;
  if (name === undefined) {
    const top = await git(repo, ["rev-parse", "--show-toplevel"], deps);
    if (!top.ok) return top;
    const common = await git(
      repo,
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      deps,
    );
    if (!common.ok) return common;
    const path = repoConfigPath(top.value.stdout.trim(), common.value.stdout.trim());
    const config = existsSync(path) ? loadRepoConfig(path) : null;
    if (config !== null && !config.ok) {
      return err({ kind: "repo-config", detail: describeConfigError(config.error) });
    }
    name = config?.value.default_branch ?? "main";
  }
  const remote = `refs/remotes/origin/${name}`;
  const found = await git(repo, ["rev-parse", "--verify", "--quiet", `${remote}^{commit}`], deps);
  return ok(found.ok ? remote : `refs/heads/${name}`);
}

/** What one prompt has inlined so far: the path prefix of this repo and the bytes of all. */
type Inlined = { readonly prefix: string; bytes: number };

/** The text at `headCommit` of each of `paths`, within the size limits. */
async function inlineText(
  repo: string,
  headCommit: string,
  paths: readonly string[],
  deps: RunDeps,
  shared: Inlined = { prefix: "", bytes: 0 },
): Promise<Result<Pick<Change, "files" | "omitted" | "paths">, ChangeError>> {
  const files: { path: string; text: string }[] = [];
  const omitted: string[] = [];
  const names: string[] = [];
  for (const path of paths) {
    const shown = await git(repo, ["show", `${headCommit}:${path}`], deps);
    if (!shown.ok) return shown;
    const text = shown.value.stdout;
    const bytes = Buffer.byteLength(text);
    const name = `${shared.prefix}${path}`;
    names.push(name);
    if (text.includes("\0")) omitted.push(`${name} (binary)`);
    else if (bytes > FILE_LIMIT || shared.bytes + bytes > CODE_LIMIT)
      omitted.push(`${name} (too large)`);
    else {
      files.push({ path: name, text });
      shared.bytes += bytes;
    }
  }
  return ok({ files, omitted, paths: names });
}

/** The text at `headCommit` of each file the change touches, within the size limits. */
async function inlineFiles(
  repo: string,
  baseCommit: string,
  headCommit: string,
  deps: RunDeps,
  shared?: Inlined,
): Promise<Result<Pick<Change, "files" | "omitted" | "paths">, ChangeError>> {
  const names = await git(
    repo,
    ["diff", "--name-only", "--diff-filter=d", "-z", baseCommit, headCommit],
    deps,
  );
  if (!names.ok) return names;
  const paths = names.value.stdout.split("\0").filter((p) => p !== "");
  return inlineText(repo, headCommit, paths, deps, shared);
}

/**
 * The files of a delta review, at HEAD: the paths the delta touches and every path in
 * `cited`. A cited path that HEAD no longer has is listed as not inlined.
 */
export async function inlineDelta(
  repo: string,
  change: Change,
  cited: readonly string[],
  deps: RunDeps,
): Promise<Result<Pick<Change, "files" | "omitted" | "paths">, ChangeError>> {
  const delta = change.delta;
  if (delta === undefined || delta === null)
    return ok({
      files: change.files,
      omitted: change.omitted,
      ...(change.paths === undefined ? {} : { paths: change.paths }),
    });
  const present: string[] = [];
  const gone: string[] = [];
  for (const path of [...new Set([...delta.paths, ...cited])]) {
    const found = await git(
      repo,
      ["ls-tree", "--name-only", "-z", change.headCommit, "--", path],
      deps,
    );
    if (!found.ok) return found;
    if (found.value.stdout.split("\0").includes(path)) present.push(path);
    else if (cited.includes(path)) gone.push(`${path} (deleted)`);
  }
  const text = await inlineText(repo, change.headCommit, present, deps);
  if (!text.ok) return text;
  return ok({
    files: text.value.files,
    omitted: [...text.value.omitted, ...gone],
    paths: present,
  });
}

/** Decodes a path that git quoted: C escapes, with non-ASCII bytes as octal. */
function unquotePath(quoted: string): string {
  const bytes: number[] = [];
  const simple: Record<string, number> = {
    a: 7,
    b: 8,
    t: 9,
    n: 10,
    v: 11,
    f: 12,
    r: 13,
    '"': 34,
    "\\": 92,
  };
  const body = quoted.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const c = body.charAt(i);
    const octal = /^[0-7]{3}/.exec(body.slice(i + 1))?.[0];
    if (c !== "\\") bytes.push(...new TextEncoder().encode(c));
    else if (octal !== undefined) {
      bytes.push(Number.parseInt(octal, 8));
      i += 3;
    } else {
      bytes.push(simple[body.charAt(i + 1)] ?? body.charCodeAt(i + 1));
      i += 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** The paths the diff changes, from its `diff --git` headers, quoted ones included. */
export function changedPaths(diff: string): string[] {
  const paths: string[] = [];
  for (const m of diff.matchAll(/^(?:diff --git (.+)|deleted file (.+) \(\d+ lines\))$/gm)) {
    if (m[2] !== undefined) {
      paths.push(m[2]);
      continue;
    }
    const header = m[1] ?? "";
    const quoted = /(?:^| )("(?:[^"\\]|\\.)*")$/.exec(header)?.[1];
    if (quoted !== undefined) paths.push(unquotePath(quoted).replace(/^b\//, ""));
    else paths.push(header.replace(/^.* b\//, ""));
  }
  return paths;
}

/** The new-side lines a hunk header adds; a pure deletion adds its two neighbours. */
function hunkLines(header: string): number[] {
  const m = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(header);
  if (m === null) return [];
  const start = Number(m[1]);
  const count = m[2] === undefined ? 1 : Number(m[2]);
  if (count === 0) return [start, start + 1];
  return Array.from({ length: count }, (_, i) => start + i);
}

/** The new-side lines of each file that a `-U0` diff adds. A deleted file adds none. */
export function deltaLines(diff: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  let lines: Set<number> | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      lines = new Set();
      out.set(changedPaths(line)[0] ?? "", lines);
    } else if (line.startsWith("deleted file mode")) {
      lines = null;
    } else if (line.startsWith("@@ ")) {
      for (const n of hunkLines(line)) lines?.add(n);
    }
  }
  return out;
}

/**
 * One line per file the change deletes whole: `deleted file <path> (<n> lines)`. The diff
 * body of such a file is never read, so its size does not count against the limit.
 */
async function deletedSummary(
  repo: string,
  baseCommit: string,
  headCommit: string,
  prefix: string,
  deps: RunDeps,
): Promise<Result<string, ChangeError>> {
  const stat = await git(
    repo,
    ["diff", "--numstat", "-z", "--diff-filter=D", baseCommit, headCommit],
    deps,
  );
  if (!stat.ok) return stat;
  let out = "";
  for (const entry of stat.value.stdout.split("\0")) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(entry);
    if (m === null) continue;
    out += `deleted file ${prefix}${m[3]} (${m[2] === "-" ? 0 : m[2]} lines)\n`;
  }
  return ok(out);
}

/**
 * Every path the branch touches and the messages of its commits, as `Change` holds them. A read
 * that fails leaves its field unset: the review then counts the paths of the diff, and no message.
 */
async function readBranchFacts(
  repo: string,
  baseCommit: string,
  headCommit: string,
  prefix: string,
  deps: RunDeps,
): Promise<Pick<Change, "touched" | "messages">> {
  const names = await git(
    repo,
    ["diff", "--name-status", "-M", "-z", baseCommit, headCommit],
    deps,
  );
  const log = await git(
    repo,
    ["log", "--reverse", "--format=%B%x00", `${baseCommit}..${headCommit}`],
    deps,
  );
  return {
    ...(names.ok
      ? { touched: pathsOfNameStatus(names.value.stdout).map((p) => `${prefix}${p}`) }
      : {}),
    ...(log.ok ? { messages: log.value.stdout.split("\0").filter((m) => m.trim() !== "") } : {}),
  };
}

/** HEAD as one commit, its tree, and its merge base with the base ref. */
async function readIds(
  repo: string,
  baseBranch: string | undefined,
  deps: RunDeps,
): Promise<Result<Pick<Change, "baseCommit" | "headCommit" | "headTree">, ChangeError>> {
  const head = await git(repo, ["rev-parse", "--verify", "HEAD^{commit}"], deps);
  if (!head.ok) return head;
  const headCommit = head.value.stdout.trim();
  const ref = await baseRef(repo, baseBranch, deps);
  if (!ref.ok) return ref;
  const base = await git(repo, ["merge-base", ref.value, headCommit], deps);
  if (!base.ok) return base;
  const baseCommit = base.value.stdout.trim();
  const tree = await git(repo, ["rev-parse", `${headCommit}^{tree}`], deps);
  if (!tree.ok) return tree;
  const headTree = tree.value.stdout.trim();
  return ok({ baseCommit, headCommit, headTree });
}

/**
 * The review key of a card of several repositories: per repo, HEAD and its merge base; the
 * key's base is the digest of the bases and its tree the digest of the trees, in the order
 * of `parts`. A repo that landed, with its worktree still at the landed tree, keeps the base
 * it landed from: its results stay valid while the other repos of the card land. Review,
 * full verify, ship and the resume brief all take the key from here, through `cardKeyOf`.
 */
export async function reviewKeyOf(
  parts: readonly ChangePart[],
  landings: readonly PartLanding[],
  deps: RunDeps,
): Promise<Result<ReviewKey, ChangeError>> {
  const read: PartIds[] = [];
  for (const part of parts) {
    const ids = await readIds(part.repo, undefined, deps);
    if (!ids.ok) return ids;
    const landing = landings.find(
      (l) => l.repo_key === part.key && l.head_tree === ids.value.headTree,
    );
    read.push(
      landing === undefined
        ? { ...part, ...ids.value, landed: false }
        : { ...part, ...ids.value, baseCommit: landing.base_commit, landed: true },
    );
  }
  return ok({
    baseCommit: partsDigest(read.map((p) => [p.key, p.baseCommit])),
    headTree: partsDigest(read.map((p) => [p.key, p.headTree])),
    parts: read,
  });
}

/**
 * Reads the committed change of every repo of a card as one change, at the card's `key`.
 * Each repo's diff names its files `a/<key>/…` and `b/<key>/…`, and every inlined or omitted
 * path starts `<key>/`, so the same path in two repos stays two files. The size limits apply
 * to the sum. A repo with no commit adds nothing, and a landed repo adds nothing: its change
 * was reviewed before it landed. The change is empty when no repo adds a diff. Always a full
 * review.
 */
export async function readChanges(
  key: ReviewKey,
  deps: RunDeps,
): Promise<Result<Change, ChangeError>> {
  const shared: Inlined = { prefix: "", bytes: 0 };
  const diffs: string[] = [];
  const files: Change["files"][number][] = [];
  const omitted: string[] = [];
  const paths: string[] = [];
  const touched: string[] = [];
  const messages: string[] = [];
  let bytes = 0;
  for (const part of key.parts) {
    if (part.landed) continue;
    const full = await readFull(part.repo, part.baseCommit, part.headCommit, part.headTree, deps, {
      ...shared,
      prefix: `${part.key}/`,
    });
    if (!full.ok && full.error.kind === "empty") continue;
    if (!full.ok) return full;
    bytes += Buffer.byteLength(full.value.diff);
    if (bytes > DIFF_LIMIT) return err({ kind: "too-large", bytes });
    shared.bytes += full.value.files.reduce((n, f) => n + Buffer.byteLength(f.text), 0);
    diffs.push(full.value.diff);
    files.push(...full.value.files);
    omitted.push(...full.value.omitted);
    paths.push(...(full.value.paths ?? []));
    touched.push(...(full.value.touched ?? []));
    messages.push(...(full.value.messages ?? []));
  }
  const [first] = key.parts;
  if (first === undefined || diffs.length === 0) return err({ kind: "empty" });
  return ok({
    baseCommit: key.baseCommit,
    headCommit: first.headCommit,
    headTree: key.headTree,
    diff: diffs.join(""),
    files,
    omitted,
    paths,
    touched,
    messages,
    parts: key.parts,
  });
}

/**
 * Reads the committed change at HEAD of `repo`. The working tree is not looked at.
 * HEAD is resolved to one commit first, so a branch that moves during the read cannot
 * mix two commits: the tree id, diff and file text all belong to that commit.
 */
export async function readChange(
  repo: string,
  baseBranch: string | undefined,
  deps: RunDeps,
  deltaBaseFor?: (baseCommit: string) => string | null,
): Promise<Result<Change, ChangeError>> {
  const ids = await readIds(repo, baseBranch, deps);
  if (!ids.ok) return ids;
  const { baseCommit, headCommit, headTree } = ids.value;
  const deltaBase = deltaBaseFor?.(baseCommit) ?? null;
  if (deltaBase !== null) {
    const delta = await readDelta(repo, deltaBase, headTree, deps);
    if (delta.ok) {
      const facts = await readBranchFacts(repo, baseCommit, headCommit, "", deps);
      // A delta review has no `empty` or `too-large` check: its diff is the delta.
      return ok({
        baseCommit,
        headCommit,
        headTree,
        diff: "",
        files: [],
        omitted: [],
        delta: delta.value,
        ...facts,
      });
    }
    const full = await readFull(repo, baseCommit, headCommit, headTree, deps);
    return full.ok ? ok({ ...full.value, deltaFallback: delta.error }) : full;
  }
  return readFull(repo, baseCommit, headCommit, headTree, deps);
}

/** The delta from `deltaBase` to `headTree`, or why it cannot be read. */
async function readDelta(
  repo: string,
  deltaBase: string,
  headTree: string,
  deps: RunDeps,
): Promise<Result<Delta, string>> {
  const diff = await git(
    repo,
    ["diff", "--no-color", "--no-ext-diff", "-U0", deltaBase, headTree],
    deps,
  );
  if (!diff.ok) return err(describeChangeError(diff.error));
  if (diff.value.truncated) return err(`the delta diff is over ${DIFF_LIMIT} bytes`);
  const text = diff.value.stdout;
  const lines = deltaLines(text);
  return ok({ base: deltaBase, diff: text, paths: [...lines.keys()], lines });
}

/** The full review of the change: the merge base against HEAD. */
async function readFull(
  repo: string,
  baseCommit: string,
  headCommit: string,
  headTree: string,
  deps: RunDeps,
  shared?: Inlined,
): Promise<Result<Change, ChangeError>> {
  if (baseCommit === headCommit) return err({ kind: "empty" });
  const prefix = shared?.prefix ?? "";
  const diff = await git(
    repo,
    [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--diff-filter=d",
      ...(prefix === "" ? [] : [`--src-prefix=a/${prefix}`, `--dst-prefix=b/${prefix}`]),
      baseCommit,
      headCommit,
    ],
    deps,
  );
  if (!diff.ok) return diff;
  if (diff.value.truncated) return err({ kind: "too-large", bytes: DIFF_LIMIT });
  const deleted = await deletedSummary(repo, baseCommit, headCommit, prefix, deps);
  if (!deleted.ok) return deleted;
  const text = diff.value.stdout + deleted.value;
  if (text.trim() === "") return err({ kind: "empty" });
  const size = Buffer.byteLength(text);
  if (size > DIFF_LIMIT) return err({ kind: "too-large", bytes: size });
  const inlined = await inlineFiles(repo, baseCommit, headCommit, deps, shared);
  if (!inlined.ok) return inlined;
  const facts = await readBranchFacts(repo, baseCommit, headCommit, prefix, deps);
  return ok({
    baseCommit,
    headCommit,
    headTree,
    diff: text,
    ...inlined.value,
    ...facts,
  });
}
