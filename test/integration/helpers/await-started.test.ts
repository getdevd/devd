import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { exec, execHeld } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import * as proc from "../../helpers/proc.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Longest chain of waits in one test: the longest wait of any one test is 2 s (the wait and its writer run side by side).
const message = (e: unknown) => (e instanceof Error ? e.message : "");
/** What `f` returns, or the error it throws, so a failure is an assertion and not a throw. */
const attempt = (f: () => unknown): unknown => {
  try {
    return f();
  } catch (e) {
    return e;
  }
};

describe("startedIn", () => {
  test("a write that comes late passes", async () => {
    const file = join(tempDir("devd-await-started-"), "ready");
    const writer = exec({
      cmd: "sh",
      args: ["-c", `sleep 0.2; echo "4242 1700000000" > "${file}"`],
      purpose: "test: a fixture that writes late",
      // hygiene-allow real-deadline: a kill limit for a child that ends in 0.2 s.
      timeoutMs: 2000,
      env: childEnv("/nonexistent/devd-test-home"),
    });
    const got = attempt(() => proc.startedIn(file, { timeoutS: 2 }));
    await writer;
    expect(got).toEqual([{ pid: 4242, startedS: 1700000000 }]);
  });

  test("a file that is never written fails with a message that names the file", () => {
    const file = join(tempDir("devd-await-started-"), "never");
    const err = attempt(() => proc.startedIn(file, { timeoutS: 1 }));
    expect(message(err)).toContain(file);
    expect(message(err)).toContain("did not hold");
  });

  test("a process that exits before it writes fails at once with a message that names the file", async () => {
    const file = join(tempDir("devd-await-started-"), "early");
    const writer = execHeld({
      cmd: "sh",
      args: ["-c", "exit 0"],
      purpose: "test: a fixture that ends without writing",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once.
      timeoutMs: 2000,
      env: childEnv("/nonexistent/devd-test-home"),
    });
    // The writer has ended and been reaped before the wait starts: macOS has no /proc, so an
    // exit that is not yet reaped cannot be seen there while the wait blocks the event loop.
    const ended = await writer.done;
    expect(ended.exitCode).toBe(0);
    const pid = writer.pid();
    if (pid === null) throw new Error("the writer did not start");
    try {
      // A wait that the exit does not cut short ends at 2 s with another message.
      const err = attempt(() =>
        proc.startedIn(file, { timeoutS: 2, exited: () => proc.hasEnded(pid) }),
      );
      expect(message(err)).toContain(file);
      expect(message(err)).toContain("ended before");
    } finally {
      await writer.cancel();
    }
  });
});
