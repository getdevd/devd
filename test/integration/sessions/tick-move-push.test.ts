import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { VERSION } from "../../../src/core/version.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { routedTransport } from "../../helpers/fake-worker.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { roomyWorker } from "../../helpers/roomy-worker.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const KEY = "/keys/k";
const ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};
const A = "00000000-0000-4000-8000-0000000000a1";

/** Runs real git on this host; the test's machines are directories of one host. */
async function git(cwd: string, home: string, ...args: string[]): Promise<string> {
  const r = await exec({
    cmd: "git",
    args,
    purpose: "test: tick move git",
    timeoutMs: 30_000, // hygiene-allow real-deadline: a local git command
    cwd,
    env: childEnv(home, ENV),
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

test("the real tick moves a stopped card whose branch only the old worktree holds", async () => {
  const home = tempDir();
  const root = tempDir();
  const origin = join(root, "origin.git");
  const oldClone = join(root, "m1-clone");
  const newClone = join(root, "m2-clone");
  await git(root, home, "init", "-q", "--bare", "-b", "main", origin);
  await git(root, home, "clone", "-q", origin, oldClone);
  await git(oldClone, home, "commit", "-q", "--allow-empty", "-m", "base");
  await git(oldClone, home, "push", "-q", "origin", "main");
  await git(root, home, "clone", "-q", origin, newClone);
  const oldWt = join(oldClone, ".devd", "worktrees", "A-1");
  await git(oldClone, home, "worktree", "add", "-q", "-b", "devd/A-1", oldWt);
  await git(oldWt, home, "commit", "-q", "--allow-empty", "-m", "work");
  const head = await git(oldWt, home, "rev-parse", "HEAD");
  expect(await git(root, home, "ls-remote", origin, "devd/A-1")).toBe("");

  mkdirSync(join(home, ".devd"));
  const ssh = { host: "h", user: "dev", key: KEY };
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      projects: { p: { repo: "/r/o/p" } },
      watchdog: { minutes: 0, idle_minutes: 0 },
      machines: {
        hq: { slots: 1, engineers: false },
        m1: { slots: 1, ssh, repos: { p: [oldClone] } },
        m2: { slots: 2, ssh, repos: { p: [newClone] } },
      },
    }),
  );
  const clock = new FakeClock(NOW);
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const row = (id: string, name: string, card: string, cwd: string, status: "running" | "gone") => {
    insertOpen(store, {
      session_id: id,
      name,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "m1",
      runtime: "fake",
      handle: id,
      cwd,
      status: "running",
      started_at: 1_000,
    });
    if (status === "gone") store.recordSessionExit(id, null);
  };
  row(A, "eng:A-1", "A-1", oldWt, "gone");
  // The home machine's one slot is taken by another card.
  row("00000000-0000-4000-8000-0000000000b1", "eng:B-1", "B-1", join(oldClone, "b"), "running");
  store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "t",
    description: "d",
    saved_at: 1,
  });
  specPass(store, "A-1", "d", "t");
  store.close();

  const newWt = join(newClone, ".devd", "worktrees", "A-1");
  const transport = routedTransport(({ argv }) => {
    if (argv[0] === "devd" && argv[1] === "--version") return ran(0, `${VERSION}\n`);
    if (argv[0] === "devd" && argv[1] === "worker") {
      if (argv[2] === "start")
        return ran(
          0,
          JSON.stringify({
            result: "started",
            session_id: A,
            name: "eng:A-1",
            handle: "h2",
            cwd: newWt,
            branch: "devd/A-1",
            secret_hash: "a".repeat(64),
          }),
        );
      return ran(0, "{}");
    }
    return ran(0);
  });
  const hostRun = async (argv: readonly string[]) => {
    const [cmd = "", ...args] = argv;
    const cwdAt = argv.indexOf("-C");
    const r = await exec({
      cmd,
      args: cwdAt === 1 ? args.slice(2) : args,
      purpose: "test: the machine's command",
      timeoutMs: 30_000, // hygiene-allow real-deadline: a local command
      env: childEnv(home, ENV),
      ...(cwdAt === 1 ? { cwd: argv[2] } : {}),
    });
    return ran(r.exitCode ?? 1, r.stdout, r.stderr);
  };
  const routed = {
    exec: async (
      machine: string,
      argv: readonly string[],
      opts: Parameters<typeof transport.exec>[2],
    ) => (argv[0] === "devd" ? transport.exec(machine, argv, opts) : hostRun(argv)),
  };
  const real = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  let out = "";
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      out += t;
    },
    which: () => null,
    tracker: () => {
      throw new Error("tick builds no tracker");
    },
    reviewer: () => {
      throw new Error("tick builds no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => real,
    git: gitRunner,
    codeHost: () => {
      throw new Error("tick builds no code host");
    },
    readStdin: async () => "",
    transport: routed,
    tick: { seams: { worker: roomyWorker } },
  };
  const code = await main(["tick"], deps);
  expect({ code, out }).toEqual({ code: 0, out: expect.any(String) });

  const check = Store.open(dbPath, clock);
  if (!check.ok) throw new Error("store");
  const moved = check.value.getSession(A);
  check.value.close();
  expect(moved?.machine).toBe("m2");
  expect((await git(root, home, "ls-remote", origin, "devd/A-1")).split("\t")[0]).toBe(head);
});
