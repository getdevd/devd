/** The verifier checkout runs the repo's setup command once, after the commit is checked out. */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { makeVerifierCheckouts } from "../../../src/sessions/verifier-checkout.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "a1".repeat(20);

/**
 * A git that knows COMMIT; `worktree add --detach` makes the folder with the file `rev` that holds
 * the commit it was given, as a checkout holds its commit's content.
 */
function fakeGit(heads: Map<string, string>) {
  const done = (exitCode: number, stdout = "") => ({ exitCode, stdout, stderr: "" });
  return async (dir: string, args: readonly string[]) => {
    if (args[0] === "rev-parse" && args[1] === "HEAD") return done(0, heads.get(dir) ?? "");
    if (args[0] === "rev-parse") return done(0, COMMIT);
    if (args[0] === "worktree" && args[1] === "add") {
      mkdirSync(String(args[3]), { recursive: true });
      writeFileSync(join(String(args[3]), "rev"), String(args[4]));
      heads.set(String(args[3]), String(args[4]));
    }
    if (args[0] === "worktree" && args[1] === "remove") heads.delete(String(args[3]));
    return done(0);
  };
}

/**
 * Runs a setup command in process, as the unit tier runs no process. `fake-setup` finds the
 * commit in the checkout's `rev` file and writes it to `ready`; `fail-setup` exits 3 with output.
 * Each call is recorded in `runs` with the folder it ran in.
 */
function setupDeps(heads = new Map<string, string>(), runs: string[] = []) {
  const clock = new FakeClock(1_000);
  const runOverride = async (req: RunRequest): Promise<Result<RunOutput, RunError>> => {
    const cwd = req.cwd ?? "";
    runs.push(cwd);
    const out = { pid: 1, signal: null, timedOut: false, truncated: false, durationMs: 0 };
    if (req.cmd === "fail-setup")
      return ok({ ...out, exitCode: 3, stdout: "", stderr: "no-such-package" });
    const rev = existsSync(join(cwd, "rev")) ? readFileSync(join(cwd, "rev"), "utf8") : "missing";
    writeFileSync(join(cwd, "ready"), rev);
    return ok({ ...out, exitCode: 0, stdout: "", stderr: "" });
  };
  return { clock, logger: new MemoryLogger(clock), worktreeGit: fakeGit(heads), runOverride };
}

/** A clone folder whose untracked repo config sets `setup` when given. */
function clone(setup?: string[]): string {
  const dir = tempDir();
  mkdirSync(join(dir, ".devd"), { recursive: true });
  writeFileSync(
    join(dir, ".devd", "config.json"),
    JSON.stringify({
      lint: ["true"],
      build_only: ["true"],
      ...(setup === undefined ? {} : { setup }),
    }),
  );
  return dir;
}

describe("verifier checkout setup", () => {
  test("runs the setup command in the checkout of the landed commit, once", async () => {
    const dir = clone(["fake-setup"]);
    const runs: string[] = [];
    const deps = setupDeps(new Map(), runs);
    const made = await makeVerifierCheckouts("C-1", "1", [{ clone: dir, commit: COMMIT }], deps);
    if (!made.ok) throw new Error(made.error);
    const path = made.value[0]?.path ?? "";
    // The setup saw the checkout's content: it ran after the commit was checked out.
    expect(existsSync(join(path, "ready"))).toBe(true);
    expect(readFileSync(join(path, "ready"), "utf8")).toBe(COMMIT);
    const again = await makeVerifierCheckouts("C-1", "1", [{ clone: dir, commit: COMMIT }], deps);
    expect(again.ok).toBe(true);
    expect(runs).toEqual([path]);
  });

  test("sets up an existing checkout that was never set up", async () => {
    const dir = clone(["fake-setup"]);
    const path = join(dir, ".devd", "verifier", "C-2-1");
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "rev"), COMMIT);
    const runs: string[] = [];
    const deps = setupDeps(new Map([[path, COMMIT]]), runs);
    const made = await makeVerifierCheckouts("C-2", "1", [{ clone: dir, commit: COMMIT }], deps);
    expect(made.ok).toBe(true);
    expect(runs).toEqual([path]);
    expect(existsSync(join(path, "ready"))).toBe(true);
  });

  test("a failing setup fails the checkout with its output", async () => {
    const dir = clone(["fail-setup"]);
    const deps = setupDeps();
    const made = await makeVerifierCheckouts("C-3", "1", [{ clone: dir, commit: COMMIT }], deps);
    expect(made.ok).toBe(false);
    if (!made.ok) {
      expect(made.error).toContain("exit 3");
      expect(made.error).toContain("no-such-package");
    }
  });

  test("a repo with no setup command runs nothing", async () => {
    const dir = clone();
    const runs: string[] = [];
    const made = await makeVerifierCheckouts(
      "C-4",
      "1",
      [{ clone: dir, commit: COMMIT }],
      setupDeps(new Map(), runs),
    );
    expect(made.ok).toBe(true);
    expect(runs).toEqual([]);
  });
});
