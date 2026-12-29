/** A passing pre-run of the gate leaves a stamp that repoCommand reuses, until the head moves. */
import { expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { RepoConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { stampFile } from "../../../src/verify/gate-stamp.ts";
import { type Ctx, repoCommand } from "../../../src/verify/verify.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { realClock } from "../../helpers/race.ts";
import { SandboxRepo } from "../../helpers/sandbox-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { bothStages } from "../../helpers/two-stage.ts";

/** The longest one command of the fixture may take. */
const STEP_MS = 10_000;
/** Ten commands in the longest chain (five git, three pre-run, two verify), plus setup. */
const TEST_MS = 10 * STEP_MS + 10_000;

const GIT_ENV = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

test(
  "verify runs neither command on the head a pre-run passed, and both after one more commit",
  async () => {
    const base = tempDir();
    const root = join(base, "repo");
    const home = join(base, "home");
    for (const sub of ["scripts", "lint", "test/integration", "test/unit", "home"])
      mkdirSync(join(sub === "home" ? base : root, sub), { recursive: true });
    for (const f of ["scripts/test-run.sh", "scripts/gate-stamp.ts", "lint/test-tiers.ts"])
      cpSync(join(REPO_ROOT, f), join(root, f));
    symlinkSync(join(REPO_ROOT, "src"), join(root, "src"));
    symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
    writeFileSync(join(root, ".gitignore"), "node_modules\n");
    writeFileSync(join(root, "test/integration/manifest.json"), "[]");
    writeFileSync(join(root, "test/unit/a.test.ts"), "");
    const log = join(base, "bun.log");
    const bun = join(base, "stub-bun");
    writeFileSync(bun, `#!/bin/sh\n[ "$1" = test ] && echo "$*" >> "${log}"\nexit 0\n`);
    chmodSync(bun, 0o755);
    const config = RepoConfig.parse({
      lint: ["bash", "scripts/lint.sh"],
      test: ["bash", "scripts/test-run.sh"],
      test_report: ".devd/junit.xml",
      command_timeout_ms: STEP_MS,
    });
    mkdirSync(join(root, ".devd"));
    writeFileSync(join(root, ".devd/config.json"), JSON.stringify(config));

    const pre = {
      TMPDIR: base,
      DEVD_TEST_RUN_BUN: bun,
      DEVD_TEST_RUN_CORES: "4",
      DEVD_TEST_RUN_LOAD: "0.5",
      DEVD_TEST_RUN_ADMIT_WAIT: "0",
      DEVD_TEST_RUN_SNAP_CMD: "false",
      DEVD_TEST_RUN_LIMITS_CMD: "true",
    };
    const run = async (cmd: string, args: string[], extra: Record<string, string> = {}) => {
      const res = await exec({
        cmd,
        args,
        purpose: "test: gate-pass stamp fixture",
        timeoutMs: STEP_MS,
        cwd: root,
        env: childEnv(home, { ...GIT_ENV, ...extra }),
      });
      expect({ cmd, args, code: res.exitCode, err: res.stderr.slice(-300) }).toMatchObject({
        code: 0,
      });
      return res;
    };
    await run("git", ["init", "-q", "-b", "main"]);
    await run("git", ["add", "-A"]);
    await run("git", ["commit", "-q", "-m", "fixture"]);

    // The pre-runs: the plain environment. Lint stands in with the stamp writer on its own.
    await run("bun", ["scripts/gate-stamp.ts", "begin", "lint"], pre);
    await run("bun", ["scripts/gate-stamp.ts", "finish", "lint"], pre);
    await run("bash", ["scripts/test-run.sh"], pre);
    expect(existsSync(join(root, stampFile("lint")))).toBe(true);
    expect(existsSync(join(root, stampFile("test")))).toBe(true);
    const preStarts = readFileSync(log, "utf8").split("\n").filter(Boolean).length;

    const store = Store.open(join(base, "devd.db"), realClock);
    if (!store.ok) throw new Error(store.error.kind);
    const ctx: Ctx = {
      deps: {
        clock: realClock,
        logger: new MemoryLogger(realClock),
        // Verify's own variables are added by repoCommand; the rest is the pre-run's.
        env: childEnv(home, pre),
        store: store.value,
        lockDir: base,
        notice: () => {},
      },
      root,
      config,
    };
    const starts = () => readFileSync(log, "utf8").split("\n").filter(Boolean).length;

    // Same head: neither command runs. The lint command would fail here if it ran (no lint.sh).
    expect(await repoCommand(ctx, "lint")).toBeNull();
    expect(await repoCommand(ctx, "test")).toBeNull();
    expect(starts()).toBe(preStarts);

    // One more commit: both run.
    writeFileSync(join(root, "more.txt"), "more\n");
    await run("git", ["add", "-A"]);
    await run("git", ["commit", "-q", "-m", "more"]);
    expect((await repoCommand(ctx, "lint"))?.kind).toBe("lint-failed");
    expect(await repoCommand(ctx, "test")).toBeNull();
    expect(starts()).toBeGreaterThan(preStarts);
  },
  TEST_MS,
);

/** devd verify through the router, on a sandbox repo whose gate scripts leave the real stamps. */
test(
  "devd verify skips lint and test on the head a pre-run passed, and runs both after a commit",
  async () => {
    const repo = await SandboxRepo.create();
    const log = join(repo.scratch, "starts.log");
    const writer = join(REPO_ROOT, "scripts/gate-stamp.ts");
    const script = (which: string) =>
      `#!/bin/sh\nbun ${writer} begin ${which}\necho ${which} >> ${log}\nbun ${writer} finish ${which}\n`;
    repo.write("scripts/lint.sh", script("lint"));
    repo.write("scripts/test-run.sh", script("test"));
    repo.config({
      lint: ["bash", "scripts/lint.sh"],
      test: ["bash", "scripts/test-run.sh"],
      command_timeout_ms: STEP_MS,
    });
    await repo.commitAll("the gate scripts");

    const sh = async (file: string) => {
      const res = await exec({
        cmd: "bash",
        args: [file],
        purpose: "test: a pre-run of a gate script",
        timeoutMs: STEP_MS,
        cwd: repo.dir,
        env: repo.env(),
      });
      expect(res.exitCode).toBe(0);
    };
    await sh("scripts/lint.sh");
    await sh("scripts/test-run.sh");
    const starts = () => readFileSync(log, "utf8").split("\n").filter(Boolean).length;
    expect(starts()).toBe(2);

    class TickingStampClock extends SupervisedClock {
      override now(): number {
        this.advance(1);
        return super.now();
      }
    }
    const clock = new TickingStampClock(1_000_000);
    const verify = async () => {
      const store = Store.open(join(repo.home, ".devd", "devd.db"), clock);
      if (!store.ok) throw new Error(store.error.kind);
      store.value.saveCardText({
        card_id: LinearId.parse("MOX-1"),
        connection: "main",
        title: "t",
        description: "d",
        saved_at: 0,
      });
      store.value.close();
      const never = () => {
        throw new Error("devd verify never reaches this");
      };
      const deps: CliDeps = {
        clock,
        env: repo.env(),
        cwd: repo.dir,
        out: () => {},
        err: () => {},
        which: () => null,
        tracker: never,
        reviewer: never,
        verifyResults: storedVerifyResults,
        runner: never,
        git: gitRunner,
        codeHost: never,
        readStdin: async () => "",
      };
      const check = repo.check({ no_behaviour: "a refactor" });
      return bothStages(["verify", "--card", "MOX-1", "--check", check], deps);
    };

    expect(await verify()).toBe(0);
    expect(starts()).toBe(2);
    repo.write("more.txt", "more\n");
    await repo.commitAll("more");
    expect(await verify()).toBe(0);
    expect(starts()).toBe(4);
  },
  8 * STEP_MS,
);
