import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { err, ok, type Result } from "../core/result.ts";
import { describeRunError, type RunDeps, run } from "../core/run.ts";
import type { Defect } from "./review.ts";

/** The longest one git command of an eval may take. */
const GIT_MS = 60_000;

/** What git of an eval needs: with `timeLeft`, a command gets no more than the time left. */
export type GitDeps = RunDeps & { readonly timeLeft?: () => number };

/** Runs git in `dir`; the trimmed stdout, or why it failed. */
export async function gitIn(
  dir: string,
  args: readonly string[],
  deps: GitDeps,
  stdin?: string,
): Promise<Result<string, string>> {
  const left = deps.timeLeft?.() ?? GIT_MS;
  if (left <= 0) return err(`git ${args[0] ?? ""}: the trial limit is reached`);
  const res = await run(
    {
      cmd: "git",
      args: ["-C", dir, ...args],
      purpose: `eval: git ${args[0] ?? ""}`,
      timeoutMs: Math.min(GIT_MS, left),
      ...(stdin === undefined ? {} : { stdin }),
    },
    deps,
  );
  if (!res.ok) return err(`git ${args[0] ?? ""}: ${describeRunError(res.error)}`);
  const out = res.value;
  if (out.exitCode !== 0 || out.timedOut)
    return err(`git ${args.join(" ")}: ${out.timedOut ? "timed out" : out.stderr.trim()}`);
  return ok(out.stdout.replace(/\n$/, ""));
}

/**
 * A new empty repository in `dir` whose object store borrows the objects of `source` (git
 * alternates): it has no remote and no ref of `source`, and nothing is written to `source`.
 */
export async function borrowingRepo(
  source: string,
  dir: string,
  deps: GitDeps,
): Promise<Result<void, string>> {
  const common = await gitIn(
    source,
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    deps,
  );
  if (!common.ok) return common;
  mkdirSync(dir, { recursive: true });
  const init = await gitIn(dir, ["init", "-q"], deps);
  if (!init.ok) return init;
  const gitDir = await gitIn(dir, ["rev-parse", "--path-format=absolute", "--git-dir"], deps);
  if (!gitDir.ok) return gitDir;
  writeFileSync(
    join(gitDir.value, "objects", "info", "alternates"),
    `${join(common.value, "objects")}\n`,
  );
  return ok(undefined);
}

/** True when `source` holds the object `id`. */
export async function hasObject(source: string, id: string, deps: RunDeps): Promise<boolean> {
  return (await gitIn(source, ["cat-file", "-e", id], deps)).ok;
}

/**
 * The tree `tree` with the defect applied to it, written into the repository in `dir`. Fails
 * when line `defect.line` of `defect.file` is not `defect.before`.
 */
export async function plantedTree(
  dir: string,
  tree: string,
  defect: Pick<Defect, "file" | "line" | "before" | "after">,
  deps: GitDeps,
): Promise<Result<string, string>> {
  const entry = await gitIn(dir, ["ls-tree", tree, "--", defect.file], deps);
  if (!entry.ok) return entry;
  const mode = /^(\d+) blob /.exec(entry.value)?.[1];
  if (mode === undefined) return err(`${defect.file} is not a file of the tree`);
  const raw = await rawBlob(dir, `${tree}:${defect.file}`, deps);
  if (!raw.ok) return raw;
  const lines = raw.value.split("\n");
  if (lines[defect.line - 1] !== defect.before)
    return err(`line ${defect.line} of ${defect.file} is not the defect's before text`);
  if (defect.after === null) lines.splice(defect.line - 1, 1);
  else lines[defect.line - 1] = defect.after;
  const written = await gitIn(dir, ["hash-object", "-w", "--stdin"], deps, lines.join("\n"));
  if (!written.ok) return written;
  const index = await gitIn(dir, ["read-tree", tree], deps);
  if (!index.ok) return index;
  const updated = await gitIn(
    dir,
    ["update-index", "--cacheinfo", `${mode},${written.value},${defect.file}`],
    deps,
  );
  if (!updated.ok) return updated;
  return gitIn(dir, ["write-tree"], deps);
}

/** The exact bytes of a blob as text; git output is not trimmed here. */
async function rawBlob(dir: string, spec: string, deps: GitDeps): Promise<Result<string, string>> {
  const left = deps.timeLeft?.() ?? GIT_MS;
  if (left <= 0) return err("git cat-file: the trial limit is reached");
  const res = await run(
    {
      cmd: "git",
      args: ["-C", dir, "cat-file", "blob", spec],
      purpose: "eval: git cat-file",
      timeoutMs: Math.min(GIT_MS, left),
    },
    deps,
  );
  if (!res.ok) return err(describeRunError(res.error));
  if (res.value.exitCode !== 0) return err(`git cat-file ${spec}: ${res.value.stderr.trim()}`);
  return ok(res.value.stdout);
}
