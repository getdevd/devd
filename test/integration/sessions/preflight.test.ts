import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { issueLeadPolicy } from "../../../src/core/lead-policy.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { type RunOutput, type RunRequest, run } from "../../../src/core/run.ts";
import { engineerRepo } from "../../helpers/engineer-repo.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { fakeProbe, whichAll, writeRepoConfig } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

// A git child has a 60 s deadline, and one spawn starts up to this many of them in a row
// (the preflight checks, then the card's worktree). A test takes about a second when idle.
const GIT_DEADLINE_MS = 60_000;
const GIT_CHILDREN_PER_SPAWN = 12;
const CLEANUP_MS = 30_000;
const budget = (spawns: number) => spawns * GIT_CHILDREN_PER_SPAWN * GIT_DEADLINE_MS + CLEANUP_MS;

type Harness = Awaited<ReturnType<typeof engineerRepo>>;

/** Nothing the refused spawn may leave behind. */
function expectNothingCreated(t: Harness, card = "A-1") {
  expect(existsSync(t.worktree(card))).toBe(false);
  expect(t.runner.specs).toEqual([]);
  t.db((s) => {
    expect(s.runningSessions()).toEqual([]);
    expect(s.listCards()).toEqual([]);
  });
}

function output(over: Partial<RunOutput> = {}): RunOutput {
  return {
    pid: 1,
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    truncated: false,
    durationMs: 1,
    ...over,
  };
}

/** A fake runner for the setup command: records each call, answers from `reply`. */
function fakeExec(reply: () => RunOutput = () => output()) {
  const calls: {
    cmd: string;
    args: readonly string[];
    cwd: string | undefined;
    timeoutMs: number;
  }[] = [];
  const exec = async (req: RunRequest) => {
    calls.push({ cmd: req.cmd, args: req.args ?? [], cwd: req.cwd, timeoutMs: req.timeoutMs });
    return ok(reply());
  };
  return { calls, exec };
}

/**
 * Waits for a spawn to finish. It has no timeout of its own: once the setup gate is
 * released, the spawn only waits on git children, which run() kills at their own deadlines
 * (inside the test budget). A failure of the spawn is the test's to report, not cleanup's.
 */
async function settled(p: Promise<unknown>): Promise<void> {
  await p.then(noop, noop);
}
const noop = () => {};

const marker = (t: Harness, card = "A-1") => join(t.worktree(card), ".devd", "setup-done");

describe("devd spawn preflight", () => {
  test(
    "a repo without .devd/config.json is refused with the file path, and nothing is created",
    async () => {
      const t = await engineerRepo();
      const path = join(t.repo.dir, ".devd", "config.json");
      rmSync(path);
      const res = await t.cli(["spawn", "engineer", "--card", "A-1"]);
      expect(res.code).toBe(1);
      expect(res.err).toContain(path);
      expectNothingCreated(t);
    },
    budget(4),
  );

  test(
    "a TL spawn is refused the same way",
    async () => {
      const t = await engineerRepo();
      rmSync(join(t.repo.dir, ".devd", "config.json"));
      const res = await t.cli(["spawn", "tl", "--project", "p1"]);
      expect(res.code).toBe(1);
      expect(res.err).toContain("config.json");
      expectNothingCreated(t);
    },
    budget(4),
  );

  test(
    "a repo config that does not parse is refused with the parse error",
    async () => {
      const t = await engineerRepo();
      const path = writeRepoConfig(t.repo.dir, { test_report: "/abs/report.xml" });
      const res = await t.cli(["spawn", "engineer", "--card", "A-1"]);
      expect(res.code).toBe(1);
      expect(res.err).toContain(`${path}: test_report`);
      writeFileSync(path, "{not json");
      const again = await t.cli(["spawn", "engineer", "--card", "A-1"]);
      expect(again.err).toContain("not valid JSON");
      expectNothingCreated(t);
    },
    budget(4),
  );

  test(
    "an EM spawn, which has no repo, is refused by a devd of another version on the session PATH",
    async () => {
      const t = await engineerRepo();
      t.machine.probe = fakeProbe({ devdVersion: async () => ({ exitCode: 0, output: "0.0.9" }) });
      const res = await t.cli(["spawn", "em"]);
      expect(res.code).toBe(1);
      expect(res.err).toContain("devd-binary");
      expect(t.runner.specs).toEqual([]);
    },
    budget(1),
  );

  test(
    "the bun check also runs on macOS",
    async () => {
      const t = await engineerRepo();
      writeFileSync(join(t.repo.dir, ".bun-version"), "1.4.3\n");
      t.machine.probe = fakeProbe({
        platform: "darwin",
        bunVersion: async () => ({ exitCode: 0, output: "1.4.2" }),
      });
      const res = await t.cli(["spawn", "engineer", "--card", "A-1"]);
      expect(res.code).toBe(1);
      expect(res.err).toContain("bun-version");
    },
    budget(3),
  );

  test(
    "Linger=no on Linux is refused with the enable-linger command; yes and macOS pass",
    async () => {
      const t = await engineerRepo();
      t.machine.probe = fakeProbe({ linger: async () => "Linger=no\n" });
      const res = await t.cli(["spawn", "engineer", "--card", "A-1"]);
      expect(res.code).toBe(1);
      expect(res.err).toContain("loginctl enable-linger tester");
      expectNothingCreated(t);

      t.machine.probe = fakeProbe({ platform: "darwin", linger: async () => "Linger=no\n" });
      expect((await t.cli(["spawn", "engineer", "--card", "A-1"])).code).toBe(0);
      await t.cli(["stuck", "pause", "--cause", "c", "--tried", "t", "--card", "A-1"]);

      t.machine.probe = fakeProbe();
      expect((await t.cli(["spawn", "engineer", "--card", "A-1"])).code).toBe(0);
    },
    budget(4),
  );

  test(
    "a missing tool and a missing login are refused with what to do",
    async () => {
      const t = await engineerRepo();
      t.machine.which = (c) => (c === "gitleaks" ? null : `/usr/bin/${c}`);
      t.machine.probe = fakeProbe({ claudeLoggedIn: async () => false });
      const res = await t.cli(["spawn", "engineer", "--card", "A-1"]);
      expect(res.code).toBe(1);
      expect(res.err).toContain("install gitleaks");
      expect(res.err).toContain("claude auth login");
      expectNothingCreated(t);
    },
    budget(4),
  );

  test(
    "an Engineer on fewer than 4 cores is refused with the counts; 4 or 8 cores and other roles pass",
    async () => {
      const t = await engineerRepo();
      const cfgPath = join(t.repo.home, ".devd", "config.json");
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      cfg.projects.p1.min_engineer_cores = 4;
      writeFileSync(cfgPath, JSON.stringify(cfg));
      t.machine.probe = fakeProbe({ cores: 3 });
      const res = await t.cli(["spawn", "engineer", "--card", "A-1"]);
      expect(res.code).toBe(1);
      expect(res.err).toContain("cores:");
      expect(res.err).toContain("3 logical cores");
      expect(res.err).toContain("needs 4");
      expect(res.err).toContain("min_engineer_cores");
      expectNothingCreated(t);

      t.machine.probe = fakeProbe({ cores: 1 });
      expect((await t.cli(["spawn", "tl", "--project", "p1"])).code).toBe(0);
      expect((await t.cli(["spawn", "em"])).code).toBe(0);

      t.machine.probe = fakeProbe({ cores: 4 });
      expect((await t.cli(["spawn", "engineer", "--card", "A-1"])).code).toBe(0);

      t.machine.probe = fakeProbe({ cores: 8 });
      expect((await t.cli(["spawn", "engineer", "--card", "A-2"])).code).toBe(0);
    },
    budget(4),
  );

  test(
    "a machine with 1 GiB of free disk is refused with the disk line, and nothing is created",
    async () => {
      const t = await engineerRepo();
      t.machine.probe = fakeProbe({ freeDiskBytes: () => 2 ** 30 });
      const res = await t.cli(["spawn", "engineer", "--card", "A-1"]);
      expect(res.code).not.toBe(0);
      expect(res.err).toContain("devd spawn: refused, nothing was created: disk\n  disk: ");
      expect(res.err).toContain("has 1 GiB free, and a session needs 2 GiB");
      expectNothingCreated(t);
      t.db((s) => expect(s.listSessions()).toEqual([]));
    },
    budget(4),
  );

  test(
    "a project repo that is not there is refused",
    async () => {
      const t = await engineerRepo();
      const missing = join(tempDir(), "gone");
      writeFileSync(
        join(t.repo.home, ".devd", "config.json"),
        JSON.stringify({ claude_model: "m", projects: { p1: { repo: missing } } }),
      );
      const res = await t.cli(["spawn", "engineer", "--card", "A-1"]);
      expect(res.code).toBe(1);
      expect(res.err).toContain(missing);
      expectNothingCreated(t);
    },
    budget(4),
  );

  test(
    "a policy captured during legacy preflight wins before the engineer starts",
    async () => {
      const t = await engineerRepo();
      t.tracker.put(
        "A-3",
        "Todo",
        "Add a greeting",
        "## Acceptance criteria\nC1 | kind: unit | repo: t.repo.dir | assert: It greets.",
      );
      const model = "claude-sonnet-5-5";
      const config = Config.parse({
        model_registry: [{ alias: "sonnet", provider: "anthropic", model }],
        projects: {
          p1: {
            repo: t.repo.dir,
            lead_policy: {
              engineer: "sonnet",
              verifier: "sonnet",
              reviewers: { default: ["sonnet"] },
            },
          },
        },
      });
      t.machine.probe = fakeProbe({
        claudeLoggedIn: async () => {
          t.db((store) => issueLeadPolicy(config, store, "p1", "A-3"));
          return true;
        },
      });
      const res = await t.cli([
        "spawn",
        "engineer",
        "--card",
        "A-3",
        "--override",
        "--reason",
        "fixture admission",
      ]);
      expect(res).toMatchObject({ code: 0 });
      expect(t.db((store) => store.newestEngineerSession("A-3", true)?.launch_model)).toBe(model);
    },
    budget(1),
  );

  test(
    "a project for repo A, with devd spawn run in repo B, is refused naming both",
    async () => {
      const t = await engineerRepo();
      const other = await GitRepo.create({ "README.md": "b\n" }, tempDir());
      const res = await t.cli(["spawn", "engineer", "--card", "A-1"], other.dir);
      expect(res.code).toBe(1);
      expect(res.err).toContain(t.repo.dir);
      expect(res.err).toContain(other.dir);
      expectNothingCreated(t);
      expect(existsSync(join(other.dir, ".devd", "worktrees"))).toBe(false);
    },
    budget(4),
  );
});

describe("worktree setup", () => {
  test(
    "a new worktree with a bun.lock and no setup runs bun install once, before the session starts, then writes the marker",
    async () => {
      const t = await engineerRepo({ "bun.lock": "{}\n" });
      const calls: {
        cmd: string;
        args: readonly string[];
        cwd: string | undefined;
        timeoutMs: number;
      }[] = [];
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reached: () => void = () => {};
      const started = new Promise<void>((resolve) => {
        reached = resolve;
      });
      t.machine.exec = async (req) => {
        calls.push({ cmd: req.cmd, args: req.args ?? [], cwd: req.cwd, timeoutMs: req.timeoutMs });
        reached();
        await gate;
        return ok(output());
      };
      const spawning = t.cli(["spawn", "engineer", "--card", "A-1"]);
      try {
        // A tree that never runs setup finishes the spawn first, so this cannot hang.
        const first = await Promise.race([
          started.then(() => "setup"),
          spawning.then(() => "spawn"),
        ]);
        expect(first).toBe("setup");
        // Setup is running and held: no session has started and there is no marker yet.
        // The spawn lock is already released; only the reserved placeholder row exists.
        expect(t.runner.specs).toEqual([]);
        t.db((s) => expect(s.runningSessions().map((r) => r.handle)).toEqual(["pending"]));
        expect(existsSync(marker(t))).toBe(false);

        release();
        expect((await spawning).code).toBe(0);
        expect(calls).toEqual([
          {
            cmd: "bun",
            args: ["install", "--frozen-lockfile"],
            cwd: t.worktree("A-1"),
            timeoutMs: 30 * 60_000,
          },
        ]);
        expect(existsSync(marker(t))).toBe(true);
        expect(t.runner.specs).toHaveLength(1);

        await t.cli(["stuck", "pause", "--cause", "c", "--tried", "t", "--card", "A-1"]);
        expect((await t.cli(["spawn", "engineer", "--card", "A-1"])).code).toBe(0);
        expect(calls).toHaveLength(1);
      } finally {
        // Never leave the spawn holding the sessions lock if an assertion failed: let the
        // held setup go, then wait until the spawn has ended.
        release();
        await settled(spawning);
      }
    },
    budget(4),
  );

  test(
    "no setup and no bun.lock: no step and no marker",
    async () => {
      const t = await engineerRepo();
      const exec = fakeExec();
      t.machine.exec = exec.exec;
      expect((await t.cli(["spawn", "engineer", "--card", "A-1"])).code).toBe(0);
      expect(exec.calls).toEqual([]);
      expect(existsSync(marker(t))).toBe(false);
    },
    budget(4),
  );

  test(
    "setup in the config runs instead; a failure keeps the worktree, and the next spawn retries",
    async () => {
      const t = await engineerRepo({ "bun.lock": "{}\n" });
      writeRepoConfig(t.repo.dir, { setup: ["make", "deps"] });
      const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
      let fail = true;
      const exec = fakeExec(() =>
        fail ? output({ exitCode: 2, stderr: `${lines}\n` }) : output(),
      );
      t.machine.exec = exec.exec;

      const res = await t.cli(["spawn", "engineer", "--card", "A-1"]);
      expect(res.code).toBe(1);
      expect(res.err).toContain("make deps");
      expect(res.err).toContain("line 30");
      expect(res.err).toContain("line 11");
      expect(res.err).not.toContain("line 10\n");
      expect(t.runner.specs).toEqual([]);
      t.db((s) => expect(s.runningSessions()).toEqual([]));
      expect(existsSync(t.worktree("A-1"))).toBe(true);
      expect(existsSync(marker(t))).toBe(false);

      fail = false;
      expect((await t.cli(["spawn", "engineer", "--card", "A-1"])).code).toBe(0);
      expect(exec.calls.map((c) => [c.cmd, ...c.args])).toEqual([
        ["make", "deps"],
        ["make", "deps"],
      ]);
      expect(readFileSync(marker(t), "utf8")).toBe("");
      expect(t.runner.specs).toHaveLength(1);
    },
    budget(4),
  );

  test(
    "the output tail keeps the last 20 lines, blank lines included",
    async () => {
      const t = await engineerRepo();
      writeRepoConfig(t.repo.dir, { setup: ["make", "deps"] });
      // Every third line is blank, so dropping blanks would reach back past line 20 of the tail.
      const lines = Array.from({ length: 40 }, (_, i) => (i % 3 === 2 ? "" : `line ${i + 1}`));
      t.machine.exec = fakeExec(() =>
        output({ exitCode: 2, stderr: `${lines.join("\n")}\n` }),
      ).exec;
      const res = await t.cli(["spawn", "engineer", "--card", "A-1"]);
      expect(res.code).toBe(1);
      expect(res.err).toContain(`exit 2\n${lines.slice(-20).join("\n")}\n`);
      expect(res.err).not.toContain(lines[19] ?? "unreachable");
    },
    budget(4),
  );

  test(
    "a setup that times out is a failure",
    async () => {
      const t = await engineerRepo();
      writeRepoConfig(t.repo.dir, { setup: ["make", "deps"], command_timeout_ms: 5000 });
      const exec = fakeExec(() => output({ exitCode: null, timedOut: true }));
      t.machine.exec = exec.exec;
      const res = await t.cli(["spawn", "engineer", "--card", "A-1"]);
      expect(res.code).toBe(1);
      // The deadline setup is asked to keep is the config's.
      expect(exec.calls.map((c) => c.timeoutMs)).toEqual([5000]);
      expect(res.err).toContain("timed out after 5000 ms");
      expect(existsSync(marker(t))).toBe(false);
    },
    budget(4),
  );
});

describe("devd doctor", () => {
  /** A healthy machine: devd is on PATH, every tool is found, linger is on. */
  async function healthy() {
    const t = await engineerRepo();
    t.machine.which = (c) => (c === "devd" ? "/usr/bin/devd" : whichAll(c));
    return t;
  }

  test(
    "--json lists linger and each project's repo and config checks, and exits 0 when all pass",
    async () => {
      const t = await healthy();
      const res = await t.cli(["doctor", "--json"]);
      expect(res.code).toBe(0);
      const report = JSON.parse(res.out);
      expect(report.ok).toBe(true);
      expect(report.linger).toBe("ok");
      expect(report.projects).toEqual({
        p1: {
          repo: "ok",
          config: "ok",
          bun_version: "skipped",
          failures: [],
          min_engineer_cores: 1,
        },
      });
    },
    budget(2),
  );

  test(
    "a project's missing repo config alone makes doctor exit 1",
    async () => {
      const t = await healthy();
      rmSync(join(t.repo.dir, ".devd", "config.json"));
      const res = await t.cli(["doctor", "--json"]);
      const report = JSON.parse(res.out);
      expect(res.code).toBe(1);
      expect(report).toMatchObject({ ok: false, linger: "ok" });
      expect(report.projects.p1).toMatchObject({ repo: "ok", config: "fail" });
      expect(report.projects.p1.failures[0].fix).toContain("config.json");
    },
    budget(2),
  );

  test(
    "doctor prints the bun and devd binary checks, ok for matching versions and FAIL for others",
    async () => {
      const t = await healthy();
      writeFileSync(join(t.repo.dir, ".bun-version"), "1.4.3\n");
      const good = await t.cli(["doctor"]);
      expect(good.code).toBe(0);
      expect(good.out).toContain(`ok   devd binary on the session PATH is 9.9.9\n`);
      expect(good.out).toContain("ok   project p1: bun matches .bun-version\n");

      t.machine.probe = fakeProbe({
        bunVersion: async () => ({ exitCode: 0, output: "1.4.2" }),
        devdVersion: async () => ({ exitCode: 0, output: "0.0.9" }),
      });
      const bad = await t.cli(["doctor"]);
      expect(bad.code).toBe(1);
      expect(bad.out).toMatch(/^FAIL devd binary: .*0\.0\.9.*scripts\/install\.sh /m);
      expect(bad.out).toMatch(/^FAIL project p1: bun is 1\.4\.2 .*1\.4\.3/m);
      const json = JSON.parse((await t.cli(["doctor", "--json"])).out);
      expect(json).toMatchObject({ ok: false, devd_binary: "fail" });
      expect(json.projects.p1.bun_version).toBe("fail");
    },
    budget(3),
  );

  test(
    "Linger=no alone makes doctor exit 1",
    async () => {
      const t = await healthy();
      t.machine.probe = fakeProbe({ linger: async () => "Linger=no\n" });
      const res = await t.cli(["doctor", "--json"]);
      const report = JSON.parse(res.out);
      expect(res.code).toBe(1);
      expect(report).toMatchObject({ ok: false, linger: "fail" });
      expect(report.projects.p1.failures).toEqual([]);
    },
    budget(2),
  );
});

test("a configured fake setup refreshes a changed manifest in a disposable worktree", async () => {
  const guidance = readFileSync(
    join(import.meta.dir, "../../../roles/engineer-reference.md"),
    "utf8",
  ).replace(/\s+/g, " ");
  expect(guidance).toContain(
    "explicitly configured project `setup` command once in your own worktree",
  );
  const root = tempDir();
  mkdirSync(join(root, ".devd"));
  const script = join(root, "setup.js");
  writeFileSync(
    script,
    'const fs = require("node:fs"); fs.writeFileSync("installed.txt", fs.readFileSync("manifest.txt"));',
  );
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({ setup: [process.execPath, script] }),
  );
  writeFileSync(join(root, "manifest.txt"), "old");
  writeFileSync(join(root, "installed.txt"), "old");
  writeFileSync(join(root, "manifest.txt"), "new");
  expect(readFileSync(join(root, "installed.txt"), "utf8")).not.toBe("new");
  const raw: unknown = JSON.parse(readFileSync(join(root, ".devd", "config.json"), "utf8"));
  if (typeof raw !== "object" || raw === null || !("setup" in raw) || !Array.isArray(raw.setup))
    throw new Error("invalid test configuration");
  const args = raw.setup.filter((arg): arg is string => typeof arg === "string");
  const clock = new FakeClock(1);
  const result = await run(
    {
      cmd: args[0] ?? "",
      args: args.slice(1),
      cwd: root,
      purpose: "test setup",
      // hygiene-allow real-deadline: this timer uses FakeClock; the integration runner bounds the child.
      timeoutMs: 5000,
    },
    { clock, logger: new MemoryLogger(clock) },
  );
  expect(result).toMatchObject({ ok: true });
  expect(result.ok && result.value.exitCode).toBe(0);
  expect(readFileSync(join(root, "installed.txt"), "utf8")).toBe("new");
});
