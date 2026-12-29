import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../helpers/cli.ts";
import { childEnv, withPath } from "../helpers/env.ts";
import { pollGroup } from "../helpers/proc.ts";
import { tempDir } from "../helpers/tmp.ts";

const LOGIN = /^no usable Claude login \(CLAUDE_CONFIG_DIR=.+\)$/;
// The longest wait in one test: the 200 ms helper deadline, then at most 5 s of reap polling.
const SHORT_MS = 200;
// The deadline of a fake child that ends at once; it never fires.
const CHILD_MS = 3_000;
// Covers the longest test: SHORT_MS plus the 5 s reap poll, with setup.
const TEST_MS = 10_000;
setDefaultTimeout(TEST_MS);

type Fake = { env: Record<string, string>; dir: string; config: string; home: string };

/**
 * A fake `claude` first on PATH. `body` is the shell it runs after it records argv, env and pid.
 * It has run once before it is returned: macOS checks a new executable on its first run, which
 * can take longer than the 200 ms deadline of the hang tests, and the fake must start in time.
 */
async function fakeClaude(body: string): Promise<Fake> {
  const dir = tempDir("devd-fake-claude-");
  const home = tempDir("devd-fake-home-");
  const config = tempDir("devd-fake-config-");
  writeFileSync(
    join(dir, "claude"),
    [
      "#!/bin/sh",
      '[ -n "$FAKE_CLAUDE_WARM" ] && exit 0',
      `printf '%s\\n' "$@" > "${dir}/argv"`,
      `printf '%s\\n' "HOME=$HOME" "CLAUDE_CONFIG_DIR=$CLAUDE_CONFIG_DIR" "SENTINEL=$SENTINEL" "PARENT_ONLY=\${PARENT_ONLY-unset}" > "${dir}/env"`,
      `echo $$ > "${dir}/pid"`,
      body,
      "",
    ].join("\n"),
  );
  chmodSync(join(dir, "claude"), 0o755);
  const warm = await exec({
    cmd: join(dir, "claude"),
    args: [],
    purpose: "test: run the fake claude once, so its first-run check is behind it",
    timeoutMs: CHILD_MS,
    env: childEnv(home, { FAKE_CLAUDE_WARM: "1" }),
  });
  if (warm.exitCode !== 0) throw new Error("the fake claude did not run");
  const env = childEnv(home, {
    PATH: withPath(dir),
    CLAUDE_CONFIG_DIR: config,
    SENTINEL: "from-env",
  });
  return { env, dir, config, home };
}

/** Loads the helper inside the test, so a base without it fails by assertion, not by a load error. */
async function requireClaudeLogin(
  env: Record<string, string>,
  opts?: { readonly timeoutMs?: number },
): Promise<void> {
  const mod = await import("../live/fixtures/claude-login.ts").catch(() => null);
  expect(mod?.requireClaudeLogin).toBeDefined();
  await mod?.requireClaudeLogin(env, opts);
}

async function failure(env: Record<string, string>, timeoutMs = CHILD_MS): Promise<string> {
  try {
    await requireClaudeLogin(env, { timeoutMs });
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error("requireClaudeLogin returned");
}

/** True once no process is left in the child's group (run() starts each child as a group leader). */
async function gone(pid: number): Promise<boolean> {
  return (await pollGroup(pid, (members) => members.length === 0, 5_000)).length === 0;
}

const lines = (file: string) => readFileSync(file, "utf8").trimEnd().split("\n");

describe("requireClaudeLogin", () => {
  test("returns when claude exits 0, with the argv and env it was given", async () => {
    process.env.PARENT_ONLY = "parent";
    try {
      const f = await fakeClaude("exit 0");
      await requireClaudeLogin(f.env, { timeoutMs: CHILD_MS });
      expect(lines(join(f.dir, "argv"))).toEqual(["-p", "reply ok"]);
      expect(lines(join(f.dir, "env"))).toEqual([
        `HOME=${f.home}`,
        `CLAUDE_CONFIG_DIR=${f.config}`,
        "SENTINEL=from-env",
        "PARENT_ONLY=unset",
      ]);
    } finally {
      delete process.env.PARENT_ONLY;
    }
  });

  const signatures = [
    "Not logged in",
    "Invalid API key",
    "Please run /login",
    "OAuth token has expired",
    "Missing API key",
  ];
  for (const text of signatures) {
    for (const stream of ["stdout", "stderr"]) {
      test(`${text} on ${stream} is the login failure`, async () => {
        const f = await fakeClaude(`echo '${text}' ${stream === "stderr" ? ">&2" : ""}; exit 1`);
        const message = await failure(f.env);
        expect(message).toMatch(LOGIN);
        expect(message).toBe(`no usable Claude login (CLAUDE_CONFIG_DIR=${f.config})`);
      });
    }
  }

  for (const text of ["segfault", "credential service unavailable"]) {
    test(`${text} is a preflight failure`, async () => {
      const f = await fakeClaude(`echo '${text}'; exit 1`);
      const message = await failure(f.env);
      expect(message.startsWith("claude preflight failed")).toBe(true);
      expect(message).toContain(text);
    });
  }

  test("a claude that is not on PATH is a preflight failure", async () => {
    const f = await fakeClaude("exit 0");
    const message = await failure({ ...f.env, PATH: tempDir("devd-empty-path-") });
    expect(message.startsWith("claude preflight failed")).toBe(true);
  });

  for (const printed of [false, true]) {
    test(`a claude that hangs${printed ? " after Not logged in" : ""} is killed and reaped`, async () => {
      // hygiene-allow real-deadline: the fake child hangs until the helper kills it at its 200 ms deadline.
      const f = await fakeClaude(`${printed ? "echo 'Not logged in'; " : ""}exec sleep 300`);
      const message = await failure(f.env, SHORT_MS);
      expect(message.startsWith("claude preflight failed")).toBe(true);
      expect(message).not.toMatch(/no usable Claude login/);
      const pidFile = join(f.dir, "pid");
      expect(existsSync(pidFile)).toBe(true);
      expect(await gone(Number(lines(pidFile)[0]))).toBe(true);
    });
  }
});
