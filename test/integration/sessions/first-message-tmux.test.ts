import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { claudeLaunch } from "../../../src/sessions/claude/launch.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import type { SessionSpec } from "../../../src/sessions/runner.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

const root = lastingTempDir("dt-", () => {});
const bin = join(root, "bin");
const out = join(root, "out");
mkdirSync(bin);
mkdirSync(join(root, ".claude"));
mkdirSync(join(root, "proc"));
// A fake claude: prints the length and the first 20 characters of the argument after `--`,
// then signals the tmux channel `done`.
writeFileSync(
  join(bin, "claude"),
  `#!/bin/sh
while [ "$1" != "--" ]; do shift; done
shift
printf '%s %s\\n' "$(printf %s "$1" | wc -c)" "$(printf %s "$1" | cut -c1-20)" > "${out}"
tmux wait-for -S done
`,
);
chmodSync(join(bin, "claude"), 0o755);
// A `node` of PATH that fails, as a mise shim does on a host whose config is not trusted: the
// message loader test must run the node binary of the test process, never this one.
writeFileSync(join(bin, "node"), `#!/bin/sh\necho "mise config not trusted" >&2\nexit 1\n`);
chmodSync(join(bin, "node"), 0o755);

const MESSAGE = `${"0123456789abcdefghij"}${"z".repeat(100_000 - 20)}`;
const FRESH = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f11";
const RESUME = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f12";
const env = childEnv(root, { PATH: withPath(bin) });
// Each real child here stops at this limit, so a hang ends the test; the file's budget
// holds the longest chain: a start and a wait (20 s) in each of two tests, the loader
// tests (2 x 10 s) and the two tmux stops (2 x 10 s), plus setup.
const LIMIT_MS = 10_000;
const TEST_TIMEOUT_MS = 25_000;

function specOf(firstMessage: string): SessionSpec {
  return {
    target: { role: "tl", project: "p1" },
    cwd: root,
    rolePromptFile: join(root, "role.md"),
    firstMessage,
    env: { HOME: root, PATH: "/usr/bin:/bin" },
    tools: { mcpServers: {}, allowedTools: [] },
  };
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

/**
 * The real runner, with one change: the `systemd-run` call runs its tmux command as
 * itself (a systemd user manager is not needed to test the command line). Every other
 * command it makes is answered at once.
 */
function realRunner(id: string) {
  const clock = new FakeClock(1_000);
  return createClaudeRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir: join(root, "locks"),
    procDir: join(root, "proc"),
    model: "m",
    env: { HOME: root, XDG_RUNTIME_DIR: "/run/user/1000" },
    newId: () => id,
    sandbox: { passed: false },
    exec: async (req: RunRequest) => {
      if (req.cmd === "claude") return ok(output({ stdout: "1.0.0\n" }));
      if (req.cmd === "systemctl") return ok(output({ stdout: "active\n" }));
      if (req.cmd !== "systemd-run") return ok(output());
      // The words after systemd's own `--`; systemd turns `$$` into `$`.
      const words = req.args ?? [];
      const [cmd = "", ...args] = words
        .slice(words.indexOf("--") + 1)
        .map((a) => a.replaceAll("$$", "$"));
      return ok(
        await exec({
          cmd,
          args,
          purpose: "test: run the unit's tmux command",
          // hygiene-allow real-deadline: a real tmux child; the limit only stops a hang.
          timeoutMs: LIMIT_MS,
          env,
        }),
      );
    },
  });
}

async function tmux(id: string, ...args: string[]): Promise<RunOutput> {
  return exec({
    cmd: "tmux",
    args: ["-L", `devd-${id}`, ...args],
    purpose: "test: tmux",
    // hygiene-allow real-deadline: a real tmux child; the limit only stops a hang.
    timeoutMs: LIMIT_MS,
    env,
  });
}

afterAll(async () => {
  for (const id of [FRESH, RESUME]) await tmux(id, "kill-server");
});

describe("a 100000 character first message starts a real tmux session through the runner", () => {
  const cases: [string, string, boolean][] = [
    ["fresh launch", FRESH, false],
    ["resume", RESUME, true],
  ];
  for (const [name, id, resume] of cases) {
    test(
      name,
      async () => {
        const runner = realRunner(id);
        const spec = specOf(MESSAGE);
        const ref = {
          sessionId: id,
          name: "tl:p1",
          runtime: "claude",
          handle: `devd-session-${id}`,
        };
        const res = resume ? await runner.resume(ref, spec) : await runner.start(spec);
        expect(res).toMatchObject({ ok: true });
        // The fake claude signals the channel when it has written its line.
        await tmux(id, "wait-for", "done");
        expect(readFileSync(out, "utf8")).toBe("100000 0123456789abcdefghij\n");
        expect(existsSync(join(root, "locks", `message-${id}`))).toBe(false);
        rmSync(out);
      },
      TEST_TIMEOUT_MS,
    );
  }
});

/** The loader of a resume launch's command with `claude` swapped for a printer of its arguments. */
function printerCommand(message: string, file: string): string[] {
  const plan = claudeLaunch(specOf(message), {
    sessionId: FRESH,
    model: "m",
    resume: true,
    messagePath: file,
  });
  const words = plan.args.slice(plan.args.indexOf("--") + 1).map((a) => a.replaceAll("$$", "$"));
  expect(words).toContain("devd-message");
  const at = words.indexOf("claude");
  const js = "process.stdout.write(JSON.stringify(process.argv.slice(1)))";
  const loader = words.slice(words.indexOf("devd-message") - 3, at);
  return [...loader.slice(1), process.execPath, "-e", js, "--", ...words.slice(at + 1)];
}

describe("the message loader", () => {
  test(
    "hands claude the exact bytes as the last argument and removes the file",
    async () => {
      const message = "line one\n  $HOME `x` \"q\" 'r'\n\n";
      const file = join(root, "message-exact");
      writeFileSync(file, message, { mode: 0o600 });
      const run = await exec({
        cmd: "sh",
        args: printerCommand(message, file),
        purpose: "test: run the message loader",
        // hygiene-allow real-deadline: a real child; the limit only stops a hang.
        timeoutMs: LIMIT_MS,
        env,
      });
      const argv = z.array(z.string()).parse(JSON.parse(run.stdout));
      expect(argv.at(-1)).toBe(message);
      expect(argv.at(-2)).toBe("--");
      expect(existsSync(file)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a message file that cannot be read stops the launch before claude runs",
    async () => {
      const run = await exec({
        cmd: "sh",
        args: printerCommand("x", join(root, "message-missing")),
        purpose: "test: run the message loader on a missing file",
        // hygiene-allow real-deadline: a real child; the limit only stops a hang.
        timeoutMs: LIMIT_MS,
        env,
      });
      expect(run.exitCode).not.toBe(0);
      expect(run.stdout).toBe("");
    },
    TEST_TIMEOUT_MS,
  );
});
