import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordCommand } from "../../../src/cli/command-record.ts";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { detachedVerify } from "../../../src/cli/verify-detach.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { JsonlFileLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SESSION = "00000000-0000-4000-8000-000000000001";

/** Deps that reach nothing but the env, the clock and the writers. */
function depsOf(env: Record<string, string>, over: Partial<CliDeps> = {}): CliDeps {
  const never = (what: string) => () => {
    throw new Error(`the test never reaches ${what}`);
  };
  return {
    clock: new FakeClock(1_000),
    env,
    cwd: tempDir("verify-detach-cwd-"),
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: never("verify results"),
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    verifyCard: async () => ({ result: null, error: null }),
    ...over,
  };
}

test("the verify unit carries the session id only under the handoff name", async () => {
  const home = tempDir("verify-detach-");
  const dir = join(home, "tmp", "verify-log");
  mkdirSync(dir, { recursive: true });
  // The log of the run is `<card>-<now>.log`; its status lets the follow end at once.
  writeFileSync(join(dir, "A-1-1000.log.status"), "0\n");
  let args: readonly string[] = [];
  const deps = depsOf(
    { DEVD_SESSION_ID: SESSION, DEVD_CARD: "A-1", PATH: "/bin" },
    {
      exec: async (req: RunRequest) => {
        args = req.args ?? args;
        return ok({
          pid: 1,
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: "",
          stderr: "",
          truncated: false,
          durationMs: 0,
        });
      },
    },
  );
  const logger = new JsonlFileLogger(join(home, "devd.log"), deps.clock);
  const code = await detachedVerify(["--full", "--card", "A-1"], "A-1", home, deps, logger);
  expect(code).toBe(0);
  expect(args).toContain(`DEVD_HANDOFF_SESSION_ID=${SESSION}`);
  expect(args.some((a) => a === "DEVD_SESSION_ID" || a.startsWith("DEVD_SESSION_ID="))).toBe(false);
});

test("the inner run with only the handoff identity records its command for the session", async () => {
  const home = tempDir("verify-detach-inner-");
  writeFileSync(join(home, "config.json"), JSON.stringify({ projects: { p: { repo: "/r/o/p" } } }));
  const deps = depsOf({ DEVD_HOME: home, DEVD_HANDOFF_SESSION_ID: SESSION, DEVD_CARD: "A-1" });
  await recordCommand(deps, "verify", 0, "");
  const opened = Store.open(join(home, "devd.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const events = opened.value.eventsOfKind("command.ok");
  opened.value.close();
  expect(events.map((e) => e.data.session)).toEqual([SESSION]);
});
