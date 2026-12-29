/**
 * The landed-worktree sweep against a real git repository: a branch that landed by a squash
 * merge holds no work, a branch with a later change does.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import {
  cleanupScript,
  orphanContainers,
  PRESENT_SCRIPT,
  removeLandedWorktrees,
} from "../../../src/sessions/worktrees.ts";
import { type GitRunner, gitRunner } from "../../../src/vcs/git.ts";
import { exec, linkInto } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = "A-1";
const BRANCH = `devd/${CARD}`;
const WHO = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

/** The card's change: the first line of each file. */
const CHANGED = { "a.txt": "two\n1\n2\n3\n4\n5\n6\nend\n", "b.txt": "two\n" };

/** What happens after the squash landing and before the sweep. */
type After = (repo: GitRepo, tree: Tree) => Promise<void>;

/** The card's worktree: writes a file there, or runs git there. */
type Tree = {
  readonly write: (file: string, text: string) => void;
  readonly git: (args: readonly string[]) => Promise<string>;
  readonly commitAll: (message: string) => Promise<void>;
};

function treeAt(repo: GitRepo, path: string): Tree {
  const git = (args: readonly string[]) => repo.git(["-C", path, ...args]);
  return {
    write: (file, text) => writeFileSync(join(path, file), text),
    git,
    commitAll: async (message) => {
      await git(["add", "-A"]);
      await git(["commit", "-q", "-m", message]);
    },
  };
}

/**
 * A repo whose card branch has two commits that landed on main as one squash commit. The
 * card is merged in the store and its Engineer is gone.
 */
/** What the store records for the card: `squash` is the commit that landed it. */
type Recorded = {
  readonly repoKey?: string;
  readonly record?: (store: Store, squash: string, repo: GitRepo) => Promise<void> | void;
};

/** Makes the origin of `landed` refuse every push, so a branch with work of its own stays. */
function refusePushes(remote: string): void {
  const hook = join(remote, "hooks", "pre-receive");
  mkdirSync(join(remote, "hooks"), { recursive: true });
  writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
}

/** `landed` with an origin that takes the push, as a real remote does. */
const landedAccepting = (after?: After, wrap?: (g: GitRunner) => GitRunner, recorded?: Recorded) =>
  landed(after, wrap, recorded, true);

async function landed(
  after: After = async () => {},
  wrap: (g: GitRunner) => GitRunner = (g) => g,
  recorded: Recorded = {},
  accepts = false,
) {
  const repo = await GitRepo.create({
    "a.txt": "one\n1\n2\n3\n4\n5\n6\nend\n",
    "b.txt": "one\n",
    "x.txt": "one\n",
  });
  // A Done card's branch goes only after the actual remote holds it: the repo has a bare origin.
  const remote = join(tempDir(), "remote.git");
  await repo.git(["init", "-q", "--bare", remote]);
  await repo.git(["remote", "add", "origin", remote]);
  if (!accepts) refusePushes(remote);
  const path = join(repo.dir, ".devd", "worktrees", CARD);
  await repo.git(["worktree", "add", "-q", "-b", BRANCH, path]);
  const tree = treeAt(repo, path);
  for (const [file, text] of Object.entries(CHANGED)) {
    tree.write(file, text);
    await tree.commitAll(`change ${file}`);
  }
  await repo.git(["merge", "-q", "--squash", BRANCH]);
  await repo.git(["commit", "-q", "-m", "the card, as one commit"]);
  const squash = (await repo.git(["rev-parse", "HEAD"])).trim();
  await after(repo, tree);

  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.upsertCard({
    card_id: CardId.parse(CARD),
    repo: "r",
    card_class: null,
    spawn_time: 1,
    merge_time: 1_000,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  // The card is over: the sweep removes only the worktrees of a Done or Canceled card.
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse(CARD),
    title: "t",
    state_id: "s",
    state_name: "Done",
    url: "",
    refreshed_at: 1,
  });
  store.insertSession({
    session_id: "00000000-0000-4000-8000-000000000001",
    name: `eng:${CARD}`,
    role: "engineer",
    card_id: CARD,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "gone",
    started_at: 1,
  });
  store.recordWorktree({
    card_id: CARD,
    machine: "hq",
    path,
    branch: BRANCH,
    created_at: 1,
    ...(recorded.repoKey === undefined ? {} : { repo_key: recorded.repoKey }),
  });
  await recorded.record?.(store, squash, repo);
  const git = wrap(
    gitRunner({ clock, logger: new MemoryLogger(clock), env: childEnv(repo.dir, WHO) }),
  );
  const res = await removeLandedWorktrees({
    store,
    git,
    clock,
    lockDir: join(tempDir(), "locks"),
    transport: undefined,
  });
  const branch = await repo.git(["branch", "--list", BRANCH]);
  const state = {
    dir: existsSync(path),
    row: store.listWorktrees().some((w) => w.card_id === CARD),
    branch: branch !== "",
  };
  store.close();
  return { ...res, state };
}

const GONE = { dir: false, row: false, branch: false };
const KEPT = { dir: true, row: true, branch: true };

test("a squash-merged branch is removed", async () => {
  const res = await landedAccepting();
  expect(res.warnings).toEqual([]);
  expect(res.state).toEqual(GONE);
});

test("a branch with a change after the squash is kept", async () => {
  const res = await landed(async (_repo, tree) => {
    tree.write("a.txt", "three\n");
    await tree.commitAll("later work");
  });
  expect(res.state).toEqual(KEPT);
  expect(res.warnings.join("\n")).toContain("the branch has commits not on refs/heads/main");
});

test("main keeps the landed change and edits the same file elsewhere: removed", async () => {
  const res = await landedAccepting(async (repo) => {
    repo.write("a.txt", CHANGED["a.txt"].replace("end", "main's own edit"));
    await repo.commitAll("main edits another part of the file");
  });
  expect(res.state).toEqual(GONE);
});

test("a branch whose lines main changed again is kept", async () => {
  const res = await landed(async (repo) => {
    repo.write("a.txt", "main moved on\n");
    await repo.commitAll("main changes the same line");
  });
  expect(res.state).toEqual(KEPT);
});

test("content of the merge base that main removed later is not the card's work", async () => {
  const removeX = async (repo: GitRepo) => {
    await repo.git(["rm", "-q", "x.txt"]);
    await repo.git(["commit", "-q", "-m", "main removes a file"]);
  };
  expect((await landedAccepting(removeX)).state).toEqual(GONE);
  const res = await landed(async (repo, tree) => {
    await removeX(repo);
    tree.write("c.txt", "new\n");
    await tree.commitAll("work that did not land");
  });
  expect(res.state).toEqual(KEPT);
});

test("a detached HEAD with a change that main lacks is kept", async () => {
  const res = await landed(async (repo, tree) => {
    await tree.git(["checkout", "-q", "--detach"]);
    tree.write("b.txt", "three\n");
    await tree.commitAll("work on no branch");
    await repo.git(["branch", "-q", "-D", BRANCH]);
  });
  expect({ dir: res.state.dir, row: res.state.row }).toEqual({ dir: true, row: true });
  expect(res.warnings.join("\n")).toContain("the worktree HEAD has commits not on refs/heads/main");
});

test("a merge test that cannot run keeps the worktree", async () => {
  const res = await landed(
    async () => {},
    (git) => (req) =>
      req.args.includes("merge-tree") ? Promise.resolve(err("spawn failed")) : git(req),
  );
  expect(res.state).toEqual(KEPT);
});

/** The default branch changes the card's own line after the landing. */
const mainMovesOn: After = async (repo) => {
  repo.write("a.txt", "main moved on\n");
  await repo.commitAll("main changes the same line");
};

const wholeLanding: Recorded = {
  record: (store, squash) => store.recordLanding(CardId.parse(CARD), squash),
};

/** A repo landing of the card under `key`. */
function repoLanding(key: string): NonNullable<Recorded["record"]> {
  return (store, squash) =>
    store.recordRepoLanding({
      card_id: CARD,
      repo_key: key,
      repo: "r",
      commit_sha: squash,
      base_commit: squash,
      head_tree: squash,
      changed_files: 2,
      merged_at: 1_000,
    });
}

test("a recorded landing is the base: a later change of main to the same line does not keep the branch", async () => {
  const res = await landedAccepting(mainMovesOn, undefined, wholeLanding);
  expect(res.warnings).toEqual([]);
  expect(res.state).toEqual(GONE);
});

test("a commit on the branch after the recorded landing keeps it", async () => {
  const res = await landed(
    async (repo, tree) => {
      await mainMovesOn(repo, tree);
      tree.write("c.txt", "new\n");
      await tree.commitAll("work after the landing");
    },
    undefined,
    wholeLanding,
  );
  expect(res.state).toEqual(KEPT);
  expect(res.warnings.join("\n")).toContain("the branch has commits not on refs/heads/main");
});

test("a detached HEAD with a commit after the recorded landing keeps the worktree", async () => {
  const res = await landed(
    async (repo, tree) => {
      await mainMovesOn(repo, tree);
      await tree.git(["checkout", "-q", "--detach"]);
      tree.write("c.txt", "new\n");
      await tree.commitAll("work on no branch");
      await repo.git(["branch", "-q", "-D", BRANCH]);
    },
    undefined,
    wholeLanding,
  );
  expect({ dir: res.state.dir, row: res.state.row }).toEqual({ dir: true, row: true });
  expect(res.warnings.join("\n")).toContain("the worktree HEAD has commits not on refs/heads/main");
});

test("a recorded landing that main does not hold, or that does not exist, is not used", async () => {
  const side = await landed(mainMovesOn, undefined, {
    record: async (store, _squash, repo) => {
      // The tip of the card branch is a commit that main does not hold.
      const tip = (await repo.git(["rev-parse", BRANCH])).trim();
      store.recordLanding(CardId.parse(CARD), tip);
    },
  });
  expect(side.state).toEqual(KEPT);
  const missing = await landed(mainMovesOn, undefined, {
    record: (store) => store.recordLanding(CardId.parse(CARD), "f".repeat(40)),
  });
  expect(missing.state).toEqual(KEPT);
});

test("a landing that main reverted later is still the base", async () => {
  const res = await landedAccepting(
    async (repo) => {
      await repo.git(["revert", "--no-edit", "HEAD"]);
    },
    undefined,
    wholeLanding,
  );
  expect(res.state).toEqual(GONE);
});

test("a row of one repository of a card uses only the landing of that repository", async () => {
  const own = await landedAccepting(mainMovesOn, undefined, {
    repoKey: "b",
    record: repoLanding("b"),
  });
  expect(own.state).toEqual(GONE);
  const whole = await landed(mainMovesOn, undefined, { repoKey: "b", ...wholeLanding });
  expect(whole.state).toEqual(KEPT);
  const other = await landed(mainMovesOn, undefined, {
    repoKey: "b",
    record: repoLanding("a"),
  });
  expect(other.state).toEqual(KEPT);
});

test("a revert of the card on its branch after the recorded landing keeps it", async () => {
  // Without the landing, a merge of the reverted branch into main changes nothing in main.
  const full = await landed(
    async (repo, tree) => {
      await mainMovesOn(repo, tree);
      await tree.git(["revert", "--no-edit", "HEAD~2..HEAD"]);
    },
    undefined,
    wholeLanding,
  );
  expect(full.state).toEqual(KEPT);
  const part = await landed(
    async (_repo, tree) => {
      await tree.git(["revert", "--no-edit", "HEAD"]);
    },
    undefined,
    wholeLanding,
  );
  expect(part.state).toEqual(KEPT);
});

test("a landing as a merge commit is the base too", async () => {
  const res = await landedAccepting(async () => {}, undefined, {
    record: async (store, _squash, repo) => {
      // Land the branch as a real merge in place of the squash, then main moves on.
      await repo.git(["reset", "-q", "--hard", "HEAD~1"]);
      await repo.git(["merge", "-q", "--no-ff", "-m", "merge the card", BRANCH]);
      store.recordLanding(CardId.parse(CARD), (await repo.git(["rev-parse", "HEAD"])).trim());
      repo.write("a.txt", "main moved on\n");
      await repo.commitAll("main changes the same line");
    },
  });
  expect(res.warnings).toEqual([]);
  expect(res.state).toEqual(GONE);
});

test("a hand-made rebase landing of commits that change one line twice is kept", async () => {
  // The landing holds a change of main that the branch lacks, so the trees differ and the
  // worktree stays: the safe direction.
  const res = await landed(async () => {}, undefined, {
    record: async (store, _squash, repo) => {
      const tree = treeAt(repo, join(repo.dir, ".devd", "worktrees", CARD));
      tree.write("b.txt", "three\n");
      await tree.commitAll("change b.txt again");
      await repo.git(["reset", "-q", "--hard", "HEAD~1"]);
      repo.write("x.txt", "main\n");
      await repo.commitAll("main moves before the landing");
      await repo.git(["cherry-pick", `${BRANCH}~2`, `${BRANCH}~1`, BRANCH]);
      store.recordLanding(CardId.parse(CARD), (await repo.git(["rev-parse", "HEAD"])).trim());
      repo.write("b.txt", "main moved on\n");
      await repo.commitAll("main changes the same line");
    },
  });
  expect(res.state).toEqual(KEPT);
});

test("a revert of one commit of a hand-made rebase landing keeps the worktree", async () => {
  const res = await landed(async () => {}, undefined, {
    record: async (store, _squash, repo) => {
      // The two commits of the card land one by one; the branch then takes the first one back.
      await repo.git(["reset", "-q", "--hard", "HEAD~1"]);
      await repo.git(["cherry-pick", `${BRANCH}~1`, BRANCH]);
      store.recordLanding(CardId.parse(CARD), (await repo.git(["rev-parse", "HEAD"])).trim());
      const tree = treeAt(repo, join(repo.dir, ".devd", "worktrees", CARD));
      await tree.git(["revert", "--no-edit", "HEAD~1"]);
    },
  });
  expect(res.state).toEqual(KEPT);
});

test("a recorded landing that is the first commit of the repository keeps the worktree", async () => {
  const res = await landed(mainMovesOn, undefined, {
    record: async (store, _squash, repo) => {
      const root = (await repo.git(["rev-list", "--max-parents=0", "HEAD"])).trim();
      store.recordLanding(CardId.parse(CARD), root);
    },
  });
  expect(res.state).toEqual(KEPT);
});

test("a file that is not committed keeps the worktree of a recorded landing", async () => {
  const res = await landed(
    async (_repo, tree) => {
      tree.write("note.txt", "not committed\n");
    },
    undefined,
    wholeLanding,
  );
  expect(res.state).toEqual(KEPT);
  expect(res.warnings.join("\n")).toContain("changes that are not saved");
});

/**
 * A fake `docker` that logs each call; its three containers have a kept, a gone and no
 * directory. `more` adds containers, by id, with the directory each names under `root`.
 */
const COMPOSE_DIR = "com.docker.compose.project.working_dir";

function fakeDocker(
  stuck = false,
  more: Readonly<Record<string, string>> = {},
): {
  root: string;
  bin: string;
  tools: string;
  kept: string;
  calls: () => string[];
} {
  const root = tempDir("devd-orphans-");
  const bin = join(root, "bin");
  const kept = join(root, "kept");
  const log = join(root, "calls");
  mkdirSync(bin);
  mkdirSync(kept);
  writeFileSync(log, "");
  const body = [
    "#!/bin/sh",
    `echo "$*" >> "${log}"`,
    'case "$1" in',
    // A stuck `ps` ignores SIGTERM and never ends: only the kill ends it.
    stuck
      ? "  ps) trap '' TERM; while :; do sleep 0.2; done ;;"
      : `  ps) printf 'c1\\nc2\\nc3\\n${Object.keys(more)
          .map((c) => `${c}\\n`)
          .join("")}' ;;`,
    "  inspect)",
    // Only the exact template of the label gets an answer.
    `    [ "$2" = -f ] && [ "$3" = '{{index .Config.Labels "${COMPOSE_DIR}"}}' ] || exit 1`,
    "    for last; do :; done",
    '    case "$last" in',
    `      c1) echo "${kept}" ;;`,
    `      c2) echo "${join(root, "gone")}" ;;`,
    '      c3) echo "" ;;',
    ...Object.entries(more).map(([c, dir]) => `      ${c}) echo "${join(root, dir)}" ;;`),
    "    esac ;;",
    "esac",
    "",
  ].join("\n");
  writeFileSync(join(bin, "docker"), body, { mode: 0o755 });
  // The only other commands on PATH. The machine's own directories are not on it: the detached
  // prune can run after the test removed `root`, and it must not find the real docker then.
  const tools = join(root, "tools");
  for (const name of ["sh", "timeout", "nohup", "sleep"]) {
    linkInto(tools, name, Bun.which(name, { PATH: "/usr/bin:/bin" }) ?? `/usr/bin/${name}`);
  }
  const calls = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
  return { root, bin, tools, kept, calls };
}

/** Runs the probe and then the clean-up as the transport does: `sh -c <script> sh <paths>`. */
function workerCommand(idle: boolean, home: string, path: string, paths: readonly string[]) {
  return exec({
    cmd: "/bin/sh",
    args: ["-c", `${PRESENT_SCRIPT}; ${cleanupScript(idle)}`, "sh", ...paths],
    purpose: "test: the worker commands of the landed-worktree sweep",
    // hygiene-allow real-deadline: a kill limit for a command that ends at once.
    timeoutMs: 20_000,
    env: childEnv(home, { PATH: path }),
  });
}

test("an idle worker removes only the container whose compose directory is gone", async () => {
  const d = fakeDocker();
  const res = await workerCommand(true, d.root, `${d.bin}:${d.tools}`, [
    d.kept,
    join(d.kept, "none"),
  ]);
  expect(res.exitCode).toBe(0);
  // The container step prints nothing: stdout holds only the path that exists.
  expect(res.stdout).toBe(`${d.kept}\n`);
  expect(d.calls().filter((c) => c.startsWith("rm "))).toEqual(["rm -f c2"]);
});

test("a docker that ignores SIGTERM is killed at the limit and no container is removed", async () => {
  const d = fakeDocker(true);
  const res = await exec({
    cmd: "/bin/sh",
    args: ["-c", `${orphanContainers(1)} || echo killed`],
    purpose: "test: the time limit of the container step",
    // hygiene-allow real-deadline: a hang that the test kills; the step itself ends at its own 1 second kill.
    timeoutMs: 9_000,
    env: childEnv(d.root, { PATH: `${d.bin}:${d.tools}` }),
  });
  expect(res.stdout).toBe("killed\n");
  expect(d.calls().filter((c) => c.startsWith("rm "))).toEqual([]);
});

test("the default limit of the container step is a kill under the command timeout", () => {
  expect(orphanContainers()).toStartWith("timeout -s KILL 45 sh -c '");
});

test("a worker with a live session removes the orphan container and prunes no image", async () => {
  const d = fakeDocker();
  const res = await workerCommand(false, d.root, `${d.bin}:${d.tools}`, [d.kept]);
  expect(res.exitCode).toBe(0);
  expect(res.stdout).toBe(`${d.kept}\n`);
  expect(removals(d.calls())).toEqual(["rm -f c2"]);
  expect(d.calls().filter((c) => c.startsWith("image "))).toEqual([]);
});

test("the container step is in the foreground part of the clean-up, and the probe has no docker", () => {
  const script = cleanupScript(true);
  expect(script).not.toContain("rm -f -v");
  const step = script.indexOf("docker rm -f");
  expect(step).toBeGreaterThan(-1);
  expect(step).toBeLessThan(script.indexOf("(nohup"));
  expect(cleanupScript(false)).toStartWith(orphanContainers());
  expect(PRESENT_SCRIPT).not.toContain("docker");
});

test("a worker with no docker still lists the paths", async () => {
  const d = fakeDocker();
  const res = await workerCommand(true, d.root, d.tools, [d.kept]);
  expect(res.exitCode).toBe(0);
  expect(res.stdout).toBe(`${d.kept}\n`);
  expect(d.calls()).toEqual([]);
});

/**
 * A transport that runs each worker command here, with `path` as PATH. A `timeout` in a shim
 * directory on it cuts the limit of the step to 0.3 seconds.
 */
function hereTransport(home: string, path: string): Transport {
  return {
    async exec(_machine, argv) {
      const [cmd, ...args] = argv;
      return ok(
        await exec({
          cmd: cmd === "sh" || cmd === undefined ? "/bin/sh" : cmd,
          args,
          purpose: "test: a worker command of the sweep, run here",
          // hygiene-allow real-deadline: a kill limit for a command that ends within its own step limit.
          timeoutMs: 20_000,
          env: childEnv(home, { PATH: path }),
        }),
      );
    },
  };
}

/** The sweep with no landed leftover; `w1` answered and has one live session in each `cwds`. */
async function sweepWorker(transport: Transport, cwds: readonly string[]) {
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  for (const [i, cwd] of cwds.entries())
    store.insertSession({
      session_id: `00000000-0000-4000-8000-00000000000${i + 1}`,
      name: `eng:B-${i + 1}`,
      role: "engineer",
      card_id: `B-${i + 1}`,
      project: "p",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd,
      status: "running",
      started_at: 1,
    });
  const git: GitRunner = async () => {
    throw new Error("no git runs: the sweep has no landed leftover");
  };
  return removeLandedWorktrees({
    store,
    git,
    clock,
    lockDir: join(tempDir(), "locks"),
    transport,
    answered: ["w1"],
  });
}

const removals = (calls: readonly string[]) => calls.filter((c) => c.startsWith("rm "));

test("a busy worker's orphan step keeps what is protected or present and removes the rest", async () => {
  const d = fakeDocker(false, { c4: "inside/db", c5: "outer" });
  const res = await sweepWorker(hereTransport(d.root, `${d.bin}:${d.tools}`), [
    join(d.root, "inside"),
    join(d.root, "outer", "wt"),
    // Shares a prefix with the gone directory but does not hold it.
    join(d.root, "gon"),
  ]);
  expect(res).toEqual({ removed: [], warnings: [] });
  // c1 exists, c3 names no directory, c4 sits inside and c5 holds a protected path.
  expect(removals(d.calls())).toEqual(["rm -f c2"]);
  expect(d.calls().filter((c) => c.includes("prune"))).toEqual([]);
});

test("an orphan step that the limit kills is a warning of the sweep", async () => {
  const d = fakeDocker(true);
  const shim = join(d.root, "shim");
  const limit = Bun.which("timeout", { PATH: "/usr/bin:/bin" }) ?? "/usr/bin/timeout";
  mkdirSync(shim);
  writeFileSync(join(shim, "timeout"), `#!/bin/sh\nshift 3\nexec "${limit}" -s KILL 0.3 "$@"\n`, {
    mode: 0o755,
  });
  const res = await sweepWorker(hereTransport(d.root, `${d.bin}:${shim}:${d.tools}`), ["/w/x"]);
  expect(res.warnings).toEqual(["orphan containers on w1 not cleaned: exit 1"]);
  expect(removals(d.calls())).toEqual([]);
});
