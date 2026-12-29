import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { Store, type WorktreeRow } from "../../../src/core/store.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import {
  dirTestFor,
  readTextFor,
  removeIfSaved,
  runnerFor,
} from "../../../src/sessions/worktrees.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { porcelain } from "../../helpers/status-tree.ts";
import { tempDir } from "../../helpers/tmp.ts";

const REPORT = ".devd-test-report.xml";
const CONFIG = JSON.stringify({ lint: ["true"], test: ["true"], test_report: REPORT });
const UNSAVED = "the worktree has changes that are not saved";

function store(): Store {
  const s = Store.open(join(tempDir("devd-wt-report-"), "db"), new FakeClock(1_000), {});
  if (!s.ok) throw new Error("store");
  return s.value;
}

/** A git whose status prints these untracked files; every other command exits 0 with no output. */
function statusGit(untracked: readonly string[]): GitRunner {
  return async (req) => {
    const stdout = req.args.includes("status") ? porcelain({ untracked }, req.args) : "";
    return ok({ exitCode: 0, stdout, stderr: "" });
  };
}

/** A landed worktree on HQ: its main checkout's repo config names the report. */
function hqRemoval(untracked: readonly string[]) {
  const root = tempDir("devd-wt-report-");
  const row: WorktreeRow = {
    card_id: "A-1",
    machine: "hq",
    path: join(root, ".devd", "worktrees", "A-1"),
    branch: "devd/A-1",
    created_at: 1,
  };
  mkdirSync(row.path, { recursive: true });
  writeFileSync(join(root, ".devd", "config.json"), CONFIG);
  const deps = { git: statusGit(untracked), transport: undefined };
  const machine = {
    runner: runnerFor("hq", deps),
    dirTest: dirTestFor("hq", deps),
    readText: readTextFor("hq", deps),
  };
  return removeIfSaved(row, store(), machine);
}

describe("the unsaved-work check of a landed worktree and the untracked test report", () => {
  test("only the report is no unsaved work", async () => {
    expect(await hqRemoval([REPORT])).toEqual(ok(null));
  });

  test("the report and an untracked other.txt is unsaved work", async () => {
    expect(await hqRemoval([REPORT, "other.txt"])).toEqual(ok(UNSAVED));
  });

  test("the report and an untracked .devd/notes.txt is unsaved work", async () => {
    expect(await hqRemoval([REPORT, ".devd/notes.txt"])).toEqual(ok(UNSAVED));
  });

  test("the setup marker and the report are no unsaved work", async () => {
    expect(await hqRemoval([".devd/setup-done", REPORT])).toEqual(ok(null));
  });

  test("on a worker the repo config is read there, and only the report is no unsaved work", async () => {
    const root = "/w/repo";
    const row: WorktreeRow = {
      card_id: "A-1",
      machine: "example-vm-3",
      path: `${root}/.devd/worktrees/A-1`,
      branch: "devd/A-1",
      created_at: 1,
    };
    const reads: string[] = [];
    const answer = (argv: readonly string[]): Partial<RunOutput> => {
      if (argv[0] === "cat") {
        reads.push(argv[2] ?? "");
        return argv[2] === `${root}/.devd/config.json`
          ? { exitCode: 0, stdout: CONFIG }
          : { exitCode: 1 };
      }
      if (argv.includes("status"))
        return { exitCode: 0, stdout: porcelain({ untracked: [REPORT] }, argv) };
      if (argv.includes("symbolic-ref"))
        return { exitCode: 0, stdout: "refs/remotes/origin/main\n" };
      return { exitCode: 0 };
    };
    const transport: Transport = {
      async exec(_machine, argv) {
        const base: RunOutput = {
          pid: 1,
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: "",
          stderr: "",
          truncated: false,
          durationMs: 1,
        };
        return ok({ ...base, ...answer(argv) });
      },
    };
    const noLocal: GitRunner = async () => {
      throw new Error("the local runner must not run");
    };
    const deps = { git: noLocal, transport };
    const machine = {
      runner: runnerFor(row.machine, deps),
      dirTest: dirTestFor(row.machine, deps),
      readText: readTextFor(row.machine, deps),
    };
    expect(await removeIfSaved(row, store(), machine)).toEqual(ok(null));
    expect(reads).toEqual([`${row.path}/.devd/config.json`, `${root}/.devd/config.json`]);
  });
});
