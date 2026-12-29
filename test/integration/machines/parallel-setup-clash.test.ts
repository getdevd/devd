/**
 * Two copies of the real-tmux setup that integration files share, started side by side with
 * the same session id and socket name: each lives in its own socket directory, so neither sees
 * nor ends the other. This is what lets two integration files run at once.
 */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv, tool } from "../../helpers/env.ts";
import { endLatest, endProcessesAfterEach, ID_TMUX, startTmux } from "../../helpers/live-rig.ts";
import { pollUntilAsync } from "../../helpers/race.ts";
import { tempDir, tmuxTempDir } from "../../helpers/tmp.ts";

/** Two starts of 5 s, a 5 s wait for the server to close and one session check of 5 s, with the cleanup of 5 s: 30 s. */
const TEST_MS = 30_000;
endProcessesAfterEach(TEST_MS);

const hasSession = async (dir: string) =>
  (
    await exec({
      cmd: tool("tmux"),
      args: ["-L", "s", "has-session", "-t", `devd-${ID_TMUX}`],
      purpose: "test: ask a tmux socket for the session",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      timeoutMs: 5_000,
      env: childEnv(tempDir(), { TMUX_TMPDIR: dir }),
    })
  ).exitCode;

test(
  "two copies of the tmux setup with one id and socket name do not clash",
  async () => {
    const a = tmuxTempDir();
    const b = tmuxTempDir();
    expect(a).not.toBe(b);
    // In turn: `endLatest` ends the later start.
    await startTmux(a, ID_TMUX);
    await startTmux(b, ID_TMUX);
    expect(existsSync(join(a, `tmux-${process.getuid?.() ?? 0}`, "s"))).toBe(true);
    expect(existsSync(join(b, `tmux-${process.getuid?.() ?? 0}`, "s"))).toBe(true);
    // The latest start (b) ends; the first copy is untouched.
    await endLatest();
    // The server closes its socket a moment after kill-server returns: poll for it.
    // hygiene-allow real-deadline: a poll that ends as soon as the server is gone.
    expect(await pollUntilAsync(async () => (await hasSession(b)) !== 0, 5_000)).toBe(true);
    expect(await hasSession(a)).toBe(0);
  },
  TEST_MS,
);
