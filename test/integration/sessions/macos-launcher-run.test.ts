import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";
import { macosLaunch } from "../../../src/sessions/macos/launch.ts";
import type { SessionSpec } from "../../../src/sessions/runner.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";
const MESSAGE = `it's "quoted" $(touch pwned) and  spaced`;

/** Builds the real launch, as tmux would run it, with a fake `claude` that records what it saw. */
function setup(lockDir: string, strict = false) {
  const dir = tempDir();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const out = join(dir, "seen");
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\nps -o lstart= -p $$ > "${out}.lstart"\necho $$ > "${out}.pid"\nprintf '%s\\0' "$@" > "${out}.args"\n`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  const spec: SessionSpec = {
    target: { role: "engineer", card: LinearId.parse("A-1") },
    cwd: dir,
    rolePromptFile: join(dir, "engineer.md"),
    firstMessage: MESSAGE,
    sessionId: ID,
    env: {},
    tools: { mcpServers: {}, allowedTools: [] },
  };
  const members = join(lockDir, `members-${ID}`);
  const attempt = join(lockDir, `attempt-${ID}`);
  const plan = macosLaunch(spec, {
    sessionId: ID,
    model: "claude-opus-5-5",
    membersPath: members,
    ...(strict ? { attemptPath: attempt } : {}),
  });
  const argv = plan.args.slice(plan.args.indexOf("--") + 1);
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: dir };
  return { argv, env, out, members, attempt, dir };
}

/** Runs the launch argv under a deadline the real clock enforces. */
async function exec(s: ReturnType<typeof setup>) {
  const [cmd = "", ...args] = s.argv;
  const clock = new SupervisedClock(0);
  const res = await run(
    {
      cmd,
      args,
      purpose: "test: the macOS launcher",
      // hygiene-allow real-deadline: a kill limit for a shell that ends at once; it never fires.
      timeoutMs: 2_000,
      env: s.env,
      cwd: s.dir,
    },
    { clock, logger: new MemoryLogger(clock) },
  );
  if (!res.ok) throw new Error(`could not start ${cmd}: ${JSON.stringify(res.error)}`);
  expect(res.value.timedOut).toBe(false);
  return res.value;
}

// One short shell and one fake claude per test; a stuck one fails at the 3 s test deadline.
describe("macos launcher through a real shell", () => {
  test("runs claude with its arguments and registers its own pid and lstart", async () => {
    const lockDir = join(tempDir(), "locks");
    mkdirSync(lockDir);
    const s = setup(lockDir);
    const res = await exec(s);
    expect(res.exitCode).toBe(0);
    expect(existsSync(s.members)).toBe(true);
    const lines = existsSync(s.members)
      ? readFileSync(s.members, "utf8").trimEnd().split("\n")
      : [];
    expect(lines).toHaveLength(1);
    const pid = readFileSync(`${s.out}.pid`, "utf8").trim();
    const lstart = readFileSync(`${s.out}.lstart`, "utf8").trim();
    expect(lstart).not.toBe("");
    expect(lines[0]?.trim()).toBe(`${pid} ${lstart}`);
    const args = readFileSync(`${s.out}.args`, "utf8").split("\0").slice(0, -1);
    expect(args).toEqual([
      "--session-id",
      ID,
      "--remote-control",
      "eng:A-1",
      "--model",
      "claude-opus-5-5",
      "--permission-mode",
      "bypassPermissions",
      "--allow-dangerously-skip-permissions",
      "--append-system-prompt-file",
      join(s.dir, "engineer.md"),
      "--disallowedTools",
      "Bash(git push:*)",
      "Bash(gh pr create:*)",
      "Bash(gh pr merge:*)",
      "Bash(git config core.hooksPath:*)",
      "Artifact",
      "SendFeedback",
      "Workflow",
      "AskUserQuestion",
      "ScheduleWakeup",
      "ReportFindings",
      "ReadNotifications",
      "ListAgents",
      "Skill",
      "Agent",
      "--tools",
      "Bash",
      "Read",
      "Edit",
      "Write",
      "--disable-slash-commands",
      "--strict-mcp-config",
      "--",
      MESSAGE,
    ]);
    expect(existsSync(join(s.dir, "pwned"))).toBe(false);
  }, 3000);

  test("private attempt evidence preserves the launched session's inherited permissions", async () => {
    const lockDir = tempDir();
    const s = setup(lockDir, true);
    s.argv.unshift("sh", "-c", 'umask 022; exec "$@"', "inherited-umask");
    expect((await exec(s)).exitCode).toBe(0);
    expect(statSync(s.attempt).mode & 0o777).toBe(0o600);
    expect(statSync(`${s.out}.pid`).mode & 0o777).toBe(0o644);
  }, 3000);

  test("strict evidence preserves the existing registry's inherited locale", async () => {
    const s = setup(tempDir(), true);
    const ps = join(s.dir, "bin", "ps");
    writeFileSync(
      ps,
      '#!/bin/sh\nif [ "$LC_ALL" = C ]; then echo strict-start; else echo inherited-start; fi\n',
    );
    chmodSync(ps, 0o755);
    Object.assign(s.env, { LC_ALL: "inherited" });
    expect((await exec(s)).exitCode).toBe(0);
    const pid = readFileSync(`${s.out}.pid`, "utf8").trim();
    expect(readFileSync(s.members, "utf8").trim()).toBe(`${pid} inherited-start`);
    expect(readFileSync(s.attempt, "utf8").trim()).toBe(`${pid} strict-start`);
    expect(readFileSync(`${s.out}.lstart`, "utf8").trim()).toBe("inherited-start");
  }, 3000);

  test("unwritable strict evidence leaves session launch unchanged", async () => {
    const s = setup(tempDir(), true);
    mkdirSync(s.attempt);
    expect((await exec(s)).exitCode).toBe(0);
    expect(existsSync(`${s.out}.pid`)).toBe(true);
  }, 3000);

  test("a write fails: claude never starts", async () => {
    const s = setup(join(tempDir(), "missing", "locks"));
    const res = await exec(s);
    expect(res.exitCode).not.toBe(0);
    expect(existsSync(`${s.out}.pid`)).toBe(false);
  }, 3000);
});
