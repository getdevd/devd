import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { err, ok, type Result } from "../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../src/core/run.ts";

/** What a fake repo holds at origin's head. */
export type FakeOrigin = Readonly<Record<string, string>>;

const out = (stdout: string, exitCode = 0, stderr = ""): Result<RunOutput, RunError> =>
  ok({
    pid: 1,
    exitCode,
    signal: null,
    timedOut: false,
    stdout,
    stderr,
    truncated: false,
    durationMs: 0,
  });

/**
 * A stand-in for the git commands of a spec review's fresh checkout. Each repo path maps to the
 * files at its fetched head; `checkout` writes those files into the target. `fetches` lists the
 * repos fetched, in order. A repo in `unreachable` fails its fetch.
 */
export function fakeSpecGit(
  repos: Readonly<Record<string, FakeOrigin>>,
  unreachable: readonly string[] = [],
) {
  const fetches: string[] = [];
  const commitOf = (repo: string) => `fetched-${repo}`;
  type Handler = (dir: string, words: string[]) => Result<RunOutput, RunError>;
  const write = (dir: string, words: string[]) => {
    const commit = words.at(-1) ?? "";
    // Only the fetched head holds the new files; any other revision is the stale local tree.
    if (commit.startsWith("local-")) {
      writeFileSync(join(dir, "base.txt"), "base\n");
      return out("");
    }
    const repo = Object.keys(repos).find((r) => commitOf(r) === commit);
    const files = repo === undefined ? undefined : repos[repo];
    if (files === undefined) return out("", 1, "unknown commit");
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    return out("");
  };
  const fetch: Handler = (dir) => {
    fetches.push(dir);
    return unreachable.includes(dir) ? out("", 128, "fatal: unreachable origin") : out("");
  };
  const revParse: Handler = (dir, words) => {
    if (words.includes("--show-toplevel")) return out(dir);
    if (words.includes("--git-common-dir")) return out(join(dir, ".git"));
    if (words.some((w) => w.startsWith("refs/devd-review/"))) return out(commitOf(dir));
    return out(`local-${dir}`);
  };
  const init: Handler = (dir) => {
    mkdirSync(join(dir, ".git"), { recursive: true });
    return out("");
  };
  const updateRef: Handler = () => out("");
  const handlers: Record<string, Handler> = {
    fetch,
    "rev-parse": revParse,
    "update-ref": updateRef,
    init,
    checkout: write,
  };
  const exec = async (req: RunRequest): Promise<Result<RunOutput, RunError>> => {
    const [flag, dir, ...rest] = req.args ?? [];
    if (flag !== "-C" || dir === undefined) return err({ kind: "invalid-request", detail: "git" });
    const words = rest.filter((w, i) => w !== "-c" && rest[i - 1] !== "-c");
    const handler = handlers[words[0] ?? ""];
    return handler === undefined
      ? out("", 1, `unexpected git ${words[0] ?? ""}`)
      : handler(dir, words);
  };
  return { exec, fetches };
}
