import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deployExecCommand } from "../../../src/cli/deploy-exec.ts";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { hqClone, hqHead } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "a".repeat(40);
const TREE = "b".repeat(40);

function world(exitCode: number | null = 0) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const projects: Record<string, { repo: string }> = {};
  const save = () =>
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ projects }));
  save();
  /** A project whose repo config holds the given release settings. */
  const project = (name: string, release: { mode: string; staging_command?: string[] }) => {
    const repo = tempDir();
    mkdirSync(join(repo, ".devd"));
    writeFileSync(
      join(repo, ".devd", "config.json"),
      JSON.stringify({ lint: ["l"], test: ["t"], test_report: "r.xml", release }),
    );
    projects[name] = { repo };
    save();
  };
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(1_000);
  const read = <T>(f: (s: Store) => T): T => {
    const o = Store.open(dbPath, clock);
    if (!o.ok) throw new Error(o.error.kind);
    try {
      return f(o.value);
    } finally {
      o.value.close();
    }
  };
  const runs: RunRequest[] = [];
  let err = "";
  const never = () => {
    throw new Error("never reached");
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: "/nonexistent",
    out: () => {},
    err: (t: string) => {
      err += t;
    },
    which: () => null,
    tracker: never,
    reviewer: never,
    verifyResults: storedVerifyResults,
    runner: never,
    git: gitRunner,
    codeHost: never,
    readStdin: async () => "",
    exec: async (req) => {
      runs.push(req);
      return ok({
        pid: 1,
        exitCode,
        signal: null,
        timedOut: false,
        stdout: "out\n",
        stderr: "warn\n",
        truncated: false,
        durationMs: 1,
      });
    },
  };
  const clone = join(home, "clone");
  const output = join(home, "out.txt");
  /** Starts the process as the tick does: no command in the arguments. */
  const start = (name = "p", extra: string[] = []) =>
    deployExecCommand([name, COMMIT, "1", clone, output, ...extra], deps);
  const evs = (k: string) => read((s) => s.eventsOfKind(k).map((e) => e.data));
  return { read, runs, clone, output, project, start, evs, err: () => err };
}

describe("devd deploy-exec", () => {
  test("runs the configured command in the clone with no added argument and writes one result", async () => {
    const w = world();
    w.project("p", { mode: "merge", staging_command: ["deploy", "--env", "staging"] });
    w.read((s) => s.claimDeploy("p", COMMIT));
    expect(await w.start()).toBe(0);
    expect(w.runs).toHaveLength(1);
    expect(w.runs[0]?.cmd).toBe("deploy");
    expect(w.runs[0]?.args).toEqual(["--env", "staging"]);
    expect(w.runs[0]?.cwd).toBe(w.clone);
    expect(readFileSync(w.output, "utf8")).toBe("out\nwarn\n");
    expect(w.evs("deploy.result")).toEqual([
      { project: "p", commit: COMMIT, attempt: 1, exit: 0, output: w.output },
    ]);
  });

  test("each project runs its own command", async () => {
    const w = world();
    w.project("a", { mode: "merge", staging_command: ["deploy-a", "--env", "s"] });
    w.project("b", { mode: "auto", staging_command: ["deploy-b"] });
    w.read((s) => s.claimDeploy("a", COMMIT));
    w.read((s) => s.claimDeploy("b", COMMIT));
    expect(await w.start("a")).toBe(0);
    expect(await w.start("b")).toBe(0);
    expect(w.runs.map((r) => [r.cmd, ...(r.args ?? [])])).toEqual([
      ["deploy-a", "--env", "s"],
      ["deploy-b"],
    ]);
    expect(w.evs("deploy.result").map((e) => [e.project, e.exit])).toEqual([
      ["a", 0],
      ["b", 0],
    ]);
  });

  test("arguments with a dollar sign reach the command byte for byte", async () => {
    const w = world();
    // Built from parts: the literal text is `echo ${TOKEN}`, `${HOME}` and `$TOKEN`.
    const brace = (name: string) => ["$", "{", name, "}"].join("");
    const command = ["sh", "-c", `echo ${brace("TOKEN")}`, brace("HOME"), "$TOKEN"];
    expect(command[3]).toHaveLength(7);
    w.project("p", { mode: "merge", staging_command: command });
    w.read((s) => s.claimDeploy("p", COMMIT));
    expect(await w.start()).toBe(0);
    expect([w.runs[0]?.cmd, ...(w.runs[0]?.args ?? [])]).toEqual(command);
  });

  test("a failed command gives its exit code in the result", async () => {
    const w = world(3);
    w.project("p", { mode: "merge", staging_command: ["deploy"] });
    w.read((s) => s.claimDeploy("p", COMMIT));
    expect(await w.start()).toBe(0);
    expect(w.evs("deploy.result").map((e) => e.exit)).toEqual([3]);
  });

  test("with no launch it runs nothing and fails", async () => {
    const w = world();
    w.project("p", { mode: "merge", staging_command: ["deploy"] });
    expect(await w.start()).toBe(1);
    expect(w.runs).toHaveLength(0);
    expect(w.evs("deploy.result")).toHaveLength(0);
    expect(w.err()).toContain("has no launch");
  });

  test.each([
    ["the command is gone", { mode: "merge" }],
    ["the mode is now ask", { mode: "ask", staging_command: ["deploy"] }],
  ])(
    "when %s it runs nothing and writes a result with exit -1 and the reason",
    async (_n, release) => {
      const w = world();
      w.project("p", release);
      w.read((s) => s.claimDeploy("p", COMMIT));
      expect(await w.start()).toBe(0);
      expect(w.runs).toHaveLength(0);
      expect(readFileSync(w.output, "utf8")).toContain("has no staging command");
      expect(w.evs("deploy.result")).toEqual([
        { project: "p", commit: COMMIT, attempt: 1, exit: -1, output: w.output },
      ]);
    },
  );

  test("a project that is not in the config gets a result with exit -1", async () => {
    const w = world();
    w.read((s) => s.claimDeploy("p", COMMIT));
    expect(await w.start()).toBe(0);
    expect(w.runs).toHaveLength(0);
    expect(w.evs("deploy.result").map((e) => e.exit)).toEqual([-1]);
  });

  test("a command in the arguments is a usage error and never runs", async () => {
    const w = world();
    w.project("p", { mode: "merge", staging_command: ["deploy"] });
    w.read((s) => s.claimDeploy("p", COMMIT));
    expect(await w.start("p", ["--", "evil"])).toBe(2);
    expect(w.runs).toHaveLength(0);
  });
});

/** A git that answers each call from `answer` and records the arguments. */
function fakeGit(answer: (args: readonly string[]) => { exitCode: number; stdout: string }) {
  const calls: { cwd: string; args: string[] }[] = [];
  const git: Parameters<typeof hqHead>[0] = async (req) => {
    calls.push({ cwd: req.cwd, args: [...req.args] });
    return ok({ stderr: "", ...answer(req.args) });
  };
  return { git, calls };
}

describe("the head read and the clone at a commit", () => {
  test("the head is the origin's branch commit and its tree, with no fetch when the commit is local", async () => {
    const { git, calls } = fakeGit((args) =>
      args[0] === "ls-remote"
        ? { exitCode: 0, stdout: `${COMMIT}\trefs/heads/trunk\n` }
        : { exitCode: 0, stdout: `${TREE}\n` },
    );
    expect(await hqHead(git)("/r", "trunk")).toEqual({ commit: COMMIT, tree: TREE });
    expect(calls.map((c) => c.args)).toEqual([
      ["ls-remote", "origin", "refs/heads/trunk"],
      ["rev-parse", "--verify", "--quiet", `${COMMIT}^{tree}`],
    ]);
    expect(calls.every((c) => c.cwd === "/r")).toBe(true);
  });

  test("a commit the local repo does not hold is fetched once", async () => {
    let fetched = false;
    const { git, calls } = fakeGit((args) => {
      if (args[0] === "ls-remote") return { exitCode: 0, stdout: `${COMMIT}\trefs/heads/main\n` };
      if (args[0] === "fetch") {
        fetched = true;
        return { exitCode: 0, stdout: "" };
      }
      return fetched ? { exitCode: 0, stdout: `${TREE}\n` } : { exitCode: 1, stdout: "" };
    });
    expect(await hqHead(git)("/r", "main")).toEqual({ commit: COMMIT, tree: TREE });
    expect(calls.map((c) => c.args[0])).toEqual(["ls-remote", "rev-parse", "fetch", "rev-parse"]);
  });

  test("a branch the origin does not have gives null; a failed read throws", async () => {
    const none = fakeGit(() => ({ exitCode: 0, stdout: "" }));
    expect(await hqHead(none.git)("/r", "main")).toBeNull();
    const down = fakeGit(() => ({ exitCode: 128, stdout: "" }));
    await expect(hqHead(down.git)("/r", "main")).rejects.toThrow("ls-remote");
  });

  test("a clone at a commit clones the branch, then detaches at the commit", async () => {
    const { git, calls } = fakeGit((args) => ({
      exitCode: 0,
      stdout: args[0] === "remote" ? "url\n" : "",
    }));
    expect(await hqClone(git)("/r", "/d", { branch: "trunk", commit: COMMIT })).toBeNull();
    expect(calls).toEqual([
      { cwd: "/r", args: ["remote", "get-url", "origin"] },
      { cwd: "/r", args: ["clone", "--branch", "trunk", "--", "url", "/d"] },
      { cwd: "/d", args: ["checkout", "--detach", COMMIT] },
    ]);
  });

  test("a clone with no commit stays on main, as the release clone does", async () => {
    const { git, calls } = fakeGit((args) => ({
      exitCode: 0,
      stdout: args[0] === "remote" ? "url\n" : "",
    }));
    expect(await hqClone(git)("/r", "/d")).toBeNull();
    expect(calls.map((c) => c.args)).toEqual([
      ["remote", "get-url", "origin"],
      ["clone", "--branch", "main", "--", "url", "/d"],
    ]);
  });
});
