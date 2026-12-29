import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { CHILD_START_HEADROOM_MS } from "../../helpers/budget.ts";
import { buildHostBinary, exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The gate's deadline for this file runs from the start of the bun process (scripts/test-run.sh
// supervise(): `started` at line 517, the kill at line 536), so beforeAll counts against it.
// buildHostBinary only reads the path of the gate's binary: no compile runs here. Each test
// makes one hook call of at most CHILD_MS. Each test timeout is the child deadline plus 5 s. Worst case: 3 x 10 s = 30 s plus setup, below the
// 130 s manifest budget.
setDefaultTimeout(CHILD_START_HEADROOM_MS + 5_000);
beforeAll(async () => {
  await buildHostBinary();
}, 5_000);

/** A hook call that does not wait returns at once; one that takes longer has hung. */
const CHILD_MS = CHILD_START_HEADROOM_MS;

/** The real compiled `devd hook pre-bash`, run as a process with Claude Code's JSON on stdin. */
async function preBash(role: string, command: string) {
  const home = tempDir();
  const bin = await buildHostBinary();
  return exec({
    cmd: bin,
    args: ["hook", "pre-bash"],
    purpose: "test: devd hook pre-bash as a process",
    cwd: home,
    env: childEnv(home, {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "s",
      DEVD_ROLE: role,
    }),
    stdin: JSON.stringify({
      session_id: "s",
      cwd: home,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command },
    }),
    timeoutMs: CHILD_MS,
  });
}

describe("devd hook pre-bash with git", () => {
  test("a TL session is denied git and told which devd commands to use", async () => {
    const res = await preBash("tl", "git status");
    expect(res).toMatchObject({ exitCode: 2, timedOut: false });
    expect(res.stderr).toContain("devd guard: ");
    expect(res.stderr).toContain("devd sessions");
    expect(res.stderr).toContain("devd card show");
    expect(res.stderr).toContain("devd messages");
  });

  test("an Engineer session may run git", async () => {
    expect(await preBash("engineer", "git status")).toMatchObject({ exitCode: 0, timedOut: false });
  });

  test("a TL session may run a devd command", async () => {
    expect(await preBash("tl", "devd sessions")).toMatchObject({ exitCode: 0, timedOut: false });
  });
});
