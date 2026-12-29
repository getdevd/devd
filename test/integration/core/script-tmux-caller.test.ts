/**
 * A shell that runs `unset TMUX TMUX_PANE` and then `TMUX_TMPDIR=<other> tmux kill-server` does
 * not end the server of its caller: TMUX names a scratch server, and that server keeps its session.
 */
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { runSync } from "../../../src/core/run.ts";
import { tempDir } from "../../helpers/tmp.ts";

// hygiene-allow real-deadline: a kill limit for children that end at once.
const KILL_MS = 5000;

test("the unset line keeps a scratch server of the caller alive", () => {
  const dir = tempDir("script-tmux-");
  const sock = join(dir, "caller.sock");
  const other = join(dir, "other");
  mkdirSync(other);
  const env = { PATH: "/usr/bin:/bin:/usr/local/bin", HOME: dir };
  const tmux = (...args: string[]) =>
    runSync(["tmux", "-S", sock, ...args], { env, timeoutMs: KILL_MS });
  try {
    expect(tmux("new-session", "-d", "-s", "caller", "cat").exitCode).toBe(0);
    const script = `unset TMUX TMUX_PANE; TMUX_TMPDIR="${other}" tmux kill-server`;
    runSync(["sh", "-c", script], { env: { ...env, TMUX: `${sock},1,0` }, timeoutMs: KILL_MS });
    expect(tmux("has-session", "-t", "caller").exitCode).toBe(0);
    // Without the unset line the same call ends the caller server: the test can fail.
    runSync(["sh", "-c", script.replace("unset TMUX TMUX_PANE; ", "")], {
      env: { ...env, TMUX: `${sock},1,0` },
      timeoutMs: KILL_MS,
    });
    expect(tmux("has-session", "-t", "caller").exitCode).not.toBe(0);
  } finally {
    tmux("kill-server");
  }
});
