/** The real sweep on HQ keeps a worktree whose private git folder holds unpublished work. */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import {
  checkCodexStagingCleanup,
  openCodexStagingRecord,
  writeCodexCheckpoint,
  writeCodexStagingHead,
} from "../../../src/sessions/codex/staging-record.ts";
import { machineSessions, sessionPids } from "../../../src/sessions/macos/ps-scan.ts";
import { createMacosRunner } from "../../../src/sessions/macos/runner.ts";
import type { MachineSession } from "../../../src/sessions/runner.ts";
import { removeLandedWorktrees } from "../../../src/sessions/worktrees.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { childEnv, realDeps } from "../../helpers/env.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const WHO = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};
const CARD = "A-1";
const BRANCH = `devd/${CARD}`;
const ID = "7a1f3c52-9d4e-4b8a-8c21-5e6d0f3a9b11";
const VERIFIER_ID = "8b2f4d63-ae5f-4c9b-9d32-6f7e1a4bac22";

type Scan = () => Promise<Result<MachineSession[], { kind: "list-failed"; detail: string }>>;

/** A runner whose scans answer as the test says; the sweep reads nothing else of it. */
class ScanRunner extends StubRunner {
  readonly answer: Scan;
  constructor(answer: Scan) {
    super();
    this.answer = answer;
  }
  override machineSessions() {
    return this.answer();
  }
  override machineSessionsStrict() {
    return this.answer();
  }
}
const scanRunner = (scan: Scan) => new ScanRunner(scan);

type Options = {
  readonly runtime?: "claude" | "codex";
  readonly status?: "gone" | "running";
  readonly state?: "Done" | "Canceled";
  readonly record?: boolean;
};

async function fixture(options: Options = {}) {
  const repo = await GitRepo.create({ "a.txt": "one\n" });
  const bare = join(tempDir(), "remote.git");
  await repo.git(["init", "-q", "--bare", bare]);
  await repo.git(["remote", "add", "origin", bare]);
  await repo.git(["push", "-q", "origin", "main"]);
  const clock = new SupervisedClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const env = childEnv(repo.dir, WHO);
  const worktree = join(repo.dir, ".devd", "worktrees", CARD);
  await repo.git(["worktree", "add", "-q", "-b", BRANCH, worktree]);
  const lockDir = join(tempDir(), "locks");
  const staged =
    options.record === false
      ? null
      : await openCodexStagingRecord(lockDir, ID, worktree, realDeps(env), env);
  if (staged !== null && !staged.ok) throw new Error(staged.error);
  const directory = staged?.value.directory ?? "";
  store.upsertCard({
    card_id: CardId.parse(CARD),
    repo: "r",
    card_class: null,
    spawn_time: 1,
    merge_time: null,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse(CARD),
    title: "t",
    state_id: "s",
    state_name: options.state ?? "Done",
    url: "",
    refreshed_at: 1,
  });
  const session = (id: string, extra: Record<string, unknown> = {}) => {
    store.insertSession({
      session_id: id,
      name: `eng:${CARD}:${id.slice(0, 4)}`,
      role: "engineer",
      card_id: CARD,
      project: "p",
      machine: "hq",
      runtime: options.runtime ?? "claude",
      handle: "h",
      cwd: worktree,
      status: options.status ?? "gone",
      started_at: 1,
      ...extra,
    });
  };
  session(ID);
  store.recordWorktree({
    card_id: CARD,
    machine: "hq",
    path: worktree,
    branch: BRANCH,
    created_at: 1,
  });
  const git = gitRunner({ clock, logger: new MemoryLogger(clock), env });
  let scan: Scan = async () => ok([]);
  const sweep = () =>
    removeLandedWorktrees({
      store,
      git,
      clock,
      lockDir,
      transport: undefined,
      local: { runner: scanRunner(() => scan()), env, logger: new MemoryLogger(clock) },
    });
  const priv = (...args: string[]) => repo.git(["--git-dir", directory, ...args]);
  /** A private commit that holds a new file, made with plumbing so the worktree stays clean. */
  const commitFile = async (name: string) => {
    const object = (await priv("hash-object", "-w", `${worktree}/a.txt`)).trim();
    await priv("update-index", "--add", "--cacheinfo", `100644,${object},${name}`);
    const tree = (await priv("write-tree")).trim();
    const parent = (await priv("rev-parse", `refs/heads/${BRANCH}`)).trim();
    const commit = (await priv("commit-tree", "-p", parent, "-m", "private", tree)).trim();
    await priv("update-ref", `refs/heads/${BRANCH}`, commit);
    return commit;
  };
  /** Puts a private commit in the repository and writes the head as the publication does. */
  const publish = async (commit: string) => {
    await repo.git(["-C", worktree, "fetch", "-q", directory, `refs/heads/${BRANCH}`]);
    await repo.git(["-C", worktree, "merge", "-q", "--ff-only", commit]);
    await writeCodexCheckpoint(lockDir, ID, commit);
    if (staged?.ok) await writeCodexStagingHead(lockDir, ID, staged.value, commit);
  };
  const files = () => [
    directory,
    join(lockDir, `codex-staging-${ID}.json`),
    join(lockDir, `codex-published-${ID}`),
    join(lockDir, `codex-cleanup-index-${ID}`),
    join(lockDir, `codex-git-${ID}`),
  ];
  mkdirSync(join(lockDir, `codex-git-${ID}`), { recursive: true });
  return {
    repo,
    store,
    worktree,
    lockDir,
    directory,
    env,
    clock,
    sweep,
    priv,
    commitFile,
    publish,
    files,
    session,
    setScan: (next: Scan) => {
      scan = next;
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function expectKept(res: Awaited<ReturnType<Fixture["sweep"]>>, f: Fixture, reason: string) {
  expect(res.removed).toEqual([]);
  expect(existsSync(f.worktree)).toBe(true);
  expect(res.warnings.some((w) => w.startsWith(`${CARD}: kept:`) && w.includes(reason))).toBe(true);
  for (const file of [f.directory, join(f.lockDir, `codex-staging-${ID}.json`)])
    expect(existsSync(file)).toBe(true);
}

describe("a private git folder with work that was not published", () => {
  test("a commit with a changed tree past the published head keeps the worktree", async () => {
    const f = await fixture();
    await f.commitFile("new.txt");
    expectKept(await f.sweep(), f, "outside the published checkpoint");
  });

  test("an empty commit past the published head keeps the worktree", async () => {
    const f = await fixture();
    const parent = (await f.priv("rev-parse", `refs/heads/${BRANCH}`)).trim();
    const tree = (await f.priv("rev-parse", `${parent}^{tree}`)).trim();
    const empty = (await f.priv("commit-tree", "-p", parent, "-m", "empty", tree)).trim();
    await f.priv("update-ref", `refs/heads/${BRANCH}`, empty);
    expectKept(await f.sweep(), f, "outside the published checkpoint");
  });

  test("a changed private index keeps the worktree", async () => {
    const f = await fixture();
    const object = (await f.priv("hash-object", "-w", `${f.worktree}/a.txt`)).trim();
    await f.priv("update-index", "--add", "--cacheinfo", `100644,${object},staged.txt`);
    expectKept(await f.sweep(), f, "index");
  });

  test("a private HEAD on another branch at the same commit keeps the worktree", async () => {
    const f = await fixture();
    const head = (await f.priv("rev-parse", `refs/heads/${BRANCH}`)).trim();
    await f.priv("update-ref", "refs/heads/other", head);
    await f.priv("symbolic-ref", "HEAD", "refs/heads/other");
    expectKept(await f.sweep(), f, "outside the published checkpoint");
  });

  test("a session that the scan lists keeps the worktree", async () => {
    const f = await fixture();
    f.setScan(async () => ok([{ sessionId: ID, name: null }]));
    expectKept(await f.sweep(), f, "still running");
  });

  test("a scan that fails keeps the worktree", async () => {
    const f = await fixture();
    f.setScan(async () => err({ kind: "list-failed", detail: "ps broke" }));
    expectKept(await f.sweep(), f, "ps broke");
  });

  test("a sweep with no local runner keeps a row that has a private folder", async () => {
    const f = await fixture();
    const res = await removeLandedWorktrees({
      store: f.store,
      git: gitRunner({ clock: f.clock, logger: new MemoryLogger(f.clock), env: f.env }),
      clock: f.clock,
      lockDir: f.lockDir,
      transport: undefined,
    });
    expectKept(res, f, "no scan");
  });

  test("a session that is not gone keeps the private folder and the worktree", async () => {
    const f = await fixture({ status: "running" });
    const res = await f.sweep();
    expect(res.removed).toEqual([]);
    expect(existsSync(f.worktree)).toBe(true);
    expect(existsSync(f.directory)).toBe(true);
  });
});

describe("a ps output that was cut short", () => {
  const cut = (stdout: string) =>
    createMacosRunner({
      clock: new FakeClock(0),
      logger: new MemoryLogger(new FakeClock(0)),
      lockDir: join(tempDir(), "locks"),
      model: "claude-opus-5-5",
      env: { HOME: "/Users/u" },
      exec: async (req: RunRequest): Promise<Result<RunOutput, never>> =>
        ok({
          pid: 1,
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: req.cmd === "ps" ? stdout : "",
          stderr: "",
          truncated: req.cmd === "ps",
          durationMs: 1,
        }),
      kill: () => {},
    });

  test("keeps the worktree, while the scan of today still answers", async () => {
    const f = await fixture();
    const runner = cut("21 node /x/claude DEVD_SESSION_ID=other\n");
    expect((await runner.machineSessions()).ok).toBe(true);
    const strict = await runner.machineSessionsStrict?.();
    expect(strict?.ok).toBe(false);
    const res = await removeLandedWorktrees({
      store: f.store,
      git: gitRunner({ clock: f.clock, logger: new MemoryLogger(f.clock), env: f.env }),
      clock: f.clock,
      lockDir: f.lockDir,
      transport: undefined,
      local: { runner, env: f.env, logger: new MemoryLogger(f.clock) },
    });
    expectKept(res, f, "cut short");
  });

  test("stop reads the same output as before", async () => {
    const clock = new FakeClock(0);
    const deps = {
      clock,
      logger: new MemoryLogger(clock),
      exec: async (): Promise<Result<RunOutput, never>> =>
        ok({
          pid: 1,
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: `31 node /x/claude DEVD_SESSION_ID=${ID}\n`,
          stderr: "",
          truncated: true,
          durationMs: 1,
        }),
    };
    expect((await sessionPids(deps, ID)).ok).toBe(true);
    expect((await machineSessions(deps)).ok).toBe(true);
    expect((await machineSessions(deps, true)).ok).toBe(false);
  });
});

describe("a private git folder whose work is published", () => {
  const cases: readonly [string, Options][] = [
    ["a Claude row", { runtime: "claude" }],
    ["a Codex row", { runtime: "codex" }],
    ["a Canceled card", { runtime: "claude", state: "Canceled" }],
  ];
  for (const [name, options] of cases) {
    test(`removes the worktree, then the files of the session: ${name}`, async () => {
      const f = await fixture(options);
      f.session(VERIFIER_ID, { name: `ver:${CARD}`, verifier: true, started_at: 9 });
      // A Canceled card never merged, so its branch must hold no commit of its own.
      if (options.state !== "Canceled") await f.publish(await f.commitFile("published.txt"));
      const res = await f.sweep();
      expect(res.warnings).toEqual([]);
      expect(res.removed).toEqual([CARD]);
      expect(existsSync(f.worktree)).toBe(false);
      for (const file of f.files()) expect(existsSync(file)).toBe(false);
    });
  }

  test("a removal cut after the worktree was deleted is finished by the next sweep", async () => {
    const f = await fixture();
    const commit = await f.commitFile("published.txt");
    await f.publish(commit);
    const checked = await checkCodexStagingCleanup(
      f.lockDir,
      ID,
      f.worktree,
      realDeps(f.env),
      f.env,
    );
    expect(checked.ok).toBe(true);
    await f.repo.git(["worktree", "remove", "--force", f.worktree]);
    const res = await f.sweep();
    expect(res.warnings).toEqual([]);
    for (const file of f.files()) expect(existsSync(file)).toBe(false);
  });
});

describe("a row that has no private git folder", () => {
  test("is removed as before, with no scan", async () => {
    const f = await fixture({ record: false });
    writeFileSync(join(f.lockDir, "keep"), "");
    f.setScan(async () => err({ kind: "list-failed", detail: "must not be read" }));
    const res = await f.sweep();
    expect(res.warnings).toEqual([]);
    expect(res.removed).toEqual([CARD]);
    expect(existsSync(f.worktree)).toBe(false);
  });
});
