import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { createMacosRunner } from "../../../src/sessions/macos/runner.ts";
import type { SessionSpec } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";

/** Runs the real launch and executor against a fake `tmux` script on the session PATH. */
function setup(script: string) {
  const dir = tempDir();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "tmux"), `#!/bin/sh\n${script}\n`);
  chmodSync(join(bin, "tmux"), 0o755);
  const env = { HOME: dir, PATH: `${bin}:/usr/bin:/bin` };
  const clock = new FakeClock(0);
  const lockDir = join(dir, "locks");
  const runner = createMacosRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir,
    model: "claude-opus-5-5",
    env,
  });
  const spec: SessionSpec = {
    target: { role: "engineer", card: LinearId.parse("A-1") },
    cwd: dir,
    rolePromptFile: join(dir, "engineer.md"),
    firstMessage: "Start card A-1.",
    sessionId: ID,
    secret: "s3cret-value",
    env,
    tools: { mcpServers: {}, allowedTools: [] },
  };
  return { runner, lockDir, spec };
}

// Each test makes at most four short processes; a stuck one fails at the 3 s test deadline.
describe("macos start log through a real shell", () => {
  test("the stderr of a failed new-session reaches the error detail", async () => {
    const s = setup(
      `case "$3" in new-session) echo "line one" >&2; echo "line two" >&2; exit 1;; esac`,
    );
    const res = await s.runner.start(s.spec);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.detail).toBe("exit code 1: line one\nline two");
    expect(existsSync(join(s.lockDir, `secret-${ID}`))).toBe(false);
  }, 3000);

  test("the stderr of a server that ends during the startup polls reaches the error detail", async () => {
    const s = setup(
      `case "$3" in
  new-session) echo "server said one" >&2; exit 0;;
  has-session) echo "no server running on the socket" >&2; exit 1;;
esac`,
    );
    const res = await s.runner.start(s.spec);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.detail).toBe("the session ended within 3 s of starting: server said one");
    expect(existsSync(join(s.lockDir, `secret-${ID}`))).toBe(false);
  }, 3000);
});
