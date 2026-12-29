/** A new Engineer worktree starts from the fetched head of origin's default branch. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { cardWorktree } from "../../../src/sessions/worktree.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Call = readonly string[];
type Opts = {
  /** The branch the repo config names; none means no config file. */
  branch?: string;
  /** The refs the repo holds, with their commits. */
  refs: Record<string, string>;
  /** The branch heads on origin: a fetch copies them into the tracking refs. */
  remote?: Record<string, string>;
  failFetch?: boolean;
  remotes?: string;
};

const good = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
const bad = (stderr: string) => ({ exitCode: 1, stdout: "", stderr });

type Started = { ref: string; sha: string }[];

/** A fetch copies the origin head it names into the tracking ref it names. */
function fetchInto(refs: Record<string, string>, args: readonly string[], opts: Opts) {
  if (opts.failFetch === true) return bad("could not read from remote");
  const [from = "", to] = (args[2] ?? "").replace(/^\+/, "").split(":");
  const head = opts.remote?.[from.replace("refs/heads/", "")];
  if (head !== undefined && to !== undefined) refs[to] = head;
  return good();
}

function revParse(refs: Record<string, string>, args: readonly string[]) {
  const sha = refs[(args.at(-1) ?? "").replace(/\^\{commit\}$/, "")];
  return sha === undefined ? bad("") : good(sha);
}

/** A scripted git over a table of refs. A fetch updates the tracking refs it names. */
function fakeGit(root: string, opts: Opts, started: Started) {
  const refs = { ...opts.refs };
  return async (_dir: string, args: readonly string[]) => {
    const [cmd, sub] = args;
    if (cmd === "remote") return good(opts.remotes ?? "origin");
    if (cmd === "fetch") return fetchInto(refs, args, opts);
    if (cmd === "rev-parse") {
      return sub === "--path-format=absolute" ? good(join(root, ".git")) : revParse(refs, args);
    }
    if (cmd === "worktree" && args[2] === "-b") {
      const ref = args.at(-1) ?? "";
      started.push({ ref, sha: refs[ref] ?? "" });
    }
    return good();
  };
}

/** A repo root whose git is scripted. */
function fixture(opts: Opts) {
  const root = tempDir();
  if (opts.branch !== undefined) {
    mkdirSync(join(root, ".devd"), { recursive: true });
    writeFileSync(
      join(root, ".devd", "config.json"),
      JSON.stringify({
        lint: ["true"],
        test: ["true"],
        test_report: ".devd/junit.xml",
        default_branch: opts.branch,
      }),
    );
  }
  const calls: Call[] = [];
  const started: Started = [];
  const run = fakeGit(root, opts, started);
  const clock = new FakeClock(0);
  const deps = {
    clock,
    logger: new MemoryLogger(clock),
    worktreeGit: async (dir: string, args: readonly string[]) => {
      calls.push(args);
      return run(dir, args);
    },
  };
  return { root, calls, started, deps };
}

const added = (calls: readonly Call[]) => calls.find((c) => c[0] === "worktree" && c[1] === "add");

describe("the launch base of an Engineer worktree", () => {
  test("fetches origin's main, then starts at the fetched head", async () => {
    const f = fixture({
      refs: { "refs/remotes/origin/main": "old", "refs/heads/main": "old" },
      remote: { main: "new" },
    });
    const res = await cardWorktree(f.root, LinearId.parse("A-1"), f.deps);
    expect(res.ok).toBe(true);
    expect(f.started).toEqual([{ ref: "refs/remotes/origin/main", sha: "new" }]);
  });

  test("uses the configured default branch when it is not main", async () => {
    const f = fixture({
      branch: "trunk",
      refs: {
        "refs/remotes/origin/trunk": "old",
        "refs/remotes/origin/main": "main-head",
        "refs/heads/main": "main-head",
      },
      remote: { trunk: "new", main: "main-head" },
    });
    const res = await cardWorktree(f.root, LinearId.parse("A-2"), f.deps);
    expect(res.ok).toBe(true);
    expect(f.started).toEqual([{ ref: "refs/remotes/origin/trunk", sha: "new" }]);
  });

  test("a failed fetch fails with the fetch error and adds no worktree", async () => {
    const f = fixture({ refs: { "refs/remotes/origin/main": "old" }, failFetch: true });
    const res = await cardWorktree(f.root, LinearId.parse("A-3"), f.deps);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("could not read from remote");
    expect(added(f.calls)).toBeUndefined();
  });

  test("a repo with no origin starts from its local branch", async () => {
    const f = fixture({ refs: { "refs/heads/main": "local" }, remotes: "" });
    const res = await cardWorktree(f.root, LinearId.parse("A-5"), f.deps);
    expect(res.ok).toBe(true);
    expect(f.calls.some((c) => c[0] === "fetch")).toBe(false);
    expect(f.started).toEqual([{ ref: "refs/heads/main", sha: "local" }]);
  });

  test("a card branch that exists is checked out as it is, with no fetch", async () => {
    const f = fixture({ refs: { "refs/heads/devd/A-4": "mine", "refs/remotes/origin/main": "x" } });
    const res = await cardWorktree(f.root, LinearId.parse("A-4"), f.deps);
    expect(res.ok).toBe(true);
    expect(f.calls.some((c) => c[0] === "fetch")).toBe(false);
    expect(added(f.calls)?.slice(2)).toEqual([
      join(f.root, ".devd", "worktrees", "A-4"),
      "devd/A-4",
    ]);
  });
});
