import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { createMacosRunner } from "../../../src/sessions/macos/runner.ts";
import type { SessionRef, SessionSpec, SessionTarget } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";

/** A runner on a scratch home; `launches` holds each launch command it ran. */
function setup() {
  const home = realpathSync(tempDir());
  const clock = new FakeClock(0);
  const launches: RunRequest[] = [];
  const configPath = join(home, ".claude.json");
  /** The folders the config marked as trusted at the moment of each launch. */
  const trustedAtLaunch: string[][] = [];
  function accepted(): string[] {
    // A config that was never written, or that does not parse, trusts nothing.
    try {
      const projects: Record<string, { hasTrustDialogAccepted?: boolean }> =
        JSON.parse(readFileSync(configPath, "utf8")).projects ?? {};
      return Object.keys(projects)
        .filter((k) => projects[k]?.hasTrustDialogAccepted === true)
        .sort();
    } catch {
      return [];
    }
  }
  const runner = createMacosRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir: join(home, "locks"),
    model: "claude-opus-5-5",
    env: { HOME: home },
    exec: async (req) => {
      if (req.cmd === "ps") return ok(done(0, ""));
      if (req.args?.[2] === "display-message") return ok(done(1, "no server running"));
      if (req.args?.includes("has-session")) return ok(done(0, ""));
      launches.push(req);
      trustedAtLaunch.push(accepted());
      return ok(done(0, ""));
    },
  });
  const spec = (cwd: string, target: SessionSpec["target"]): SessionSpec => ({
    target,
    cwd,
    rolePromptFile: join(home, "role.md"),
    firstMessage: "Start.",
    sessionId: ID,
    env: { HOME: home, PATH: "/usr/bin:/bin" },
    tools: { mcpServers: {}, allowedTools: [] },
  });
  return { home, runner, launches, trustedAtLaunch, configPath, spec, trusted: accepted };
}

const done = (exitCode: number, stderr: string) => ({
  pid: 1,
  exitCode,
  signal: null,
  timedOut: false,
  stdout: "",
  stderr,
  truncated: false,
  durationMs: 1,
});

/** A clone with one worktree, laid out as git does. */
function clone(home: string) {
  const root = join(home, "repo");
  const worktree = join(root, ".devd", "worktrees", "A-1");
  const gitDir = join(root, ".git", "worktrees", "A-1");
  mkdirSync(gitDir, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(gitDir, "commondir"), "../..\n");
  writeFileSync(join(worktree, ".git"), `gitdir: ${gitDir}\n`);
  return { root, worktree };
}

const ENGINEER: SessionTarget = { role: "engineer", card: LinearId.parse("A-1") };
const REF: SessionRef = { sessionId: ID, name: "eng:A-1", runtime: "claude", handle: `devd-${ID}` };

describe("macOS trust before launch", () => {
  test("a start of the chief of staff trusts its folder first", async () => {
    const t = setup();
    const cwd = join(t.home, "sessions", "em");
    mkdirSync(cwd, { recursive: true });
    const started = await t.runner.start(t.spec(cwd, { role: "em" }));
    expect(started.ok).toBe(true);
    expect(t.trustedAtLaunch).toEqual([[cwd]]);
  });

  test("a start and a resume of an Engineer trust the clone root and the worktree", async () => {
    const t = setup();
    const { root, worktree } = clone(t.home);
    const both = [root, worktree].sort();
    const started = await t.runner.start(t.spec(worktree, ENGINEER));
    expect(started.ok).toBe(true);
    writeFileSync(t.configPath, "{}\n");
    const resumed = await t.runner.resume(REF, t.spec(worktree, ENGINEER));
    expect(resumed.ok).toBe(true);
    expect(t.trustedAtLaunch).toEqual([both, both]);
  });

  test("an unwritable config gives trust-failed and launches nothing", async () => {
    const t = setup();
    const cwd = join(t.home, "sessions", "em");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(t.configPath, "not json");
    const started = await t.runner.start(t.spec(cwd, { role: "em" }));
    expect(started.ok ? null : started.error.kind).toBe("trust-failed");
    const resumed = await t.runner.resume(REF, t.spec(cwd, { role: "em" }));
    expect(resumed.ok ? null : resumed.error.kind).toBe("trust-failed");
    expect(t.launches).toEqual([]);
  });

  test("a config that cannot be written gives trust-failed and launches nothing", async () => {
    const t = setup();
    const cwd = join(t.home, "sessions", "em");
    mkdirSync(cwd, { recursive: true });
    // A folder where the config file belongs: the read fails, and so would the rename.
    mkdirSync(t.configPath);
    const started = await t.runner.start(t.spec(cwd, { role: "em" }));
    expect(started.ok ? null : started.error.kind).toBe("trust-failed");
    expect(t.launches).toEqual([]);
  });

  test("a valid config whose temporary file cannot be written gives trust-failed", async () => {
    const t = setup();
    const cwd = join(t.home, "sessions", "em");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(t.configPath, "{}\n");
    // A folder at the temporary path makes the write fail for every user, root included.
    mkdirSync(`${t.configPath}.devd-${process.pid}.tmp`);
    const started = await t.runner.start(t.spec(cwd, { role: "em" }));
    expect(started.ok ? null : started.error.kind).toBe("trust-failed");
    expect(t.launches).toEqual([]);
    expect(readFileSync(t.configPath, "utf8")).toBe("{}\n");
  });

  test("a Codex start leaves the config as it was", async () => {
    const t = setup();
    const { worktree } = clone(t.home);
    writeFileSync(t.configPath, "{}\n");
    await t.runner.start(
      t.spec(worktree, {
        role: "engineer",
        card: LinearId.parse("A-1"),
        model: "gpt-x",
        launch: { runner: "codex", provider: "openai" },
      }),
    );
    expect(readFileSync(t.configPath, "utf8")).toBe("{}\n");
  });
});
