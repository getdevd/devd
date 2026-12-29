/**
 * One real `devd tick` process on the home argv[2]. Each worker call runs the real
 * `devd worker <verb>` as a process of its own on the worker home argv[3]. The fake clock
 * starts at argv[4].
 */
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err } from "../../../src/core/result.ts";
import { describeRunError, run } from "../../../src/core/run.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { childEnv } from "../../helpers/env.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { realClock } from "../../helpers/race.ts";

const [home, wdir, now] = Bun.argv.slice(2);
if (!home || !wdir || !now) throw new Error("usage: <home> <worker home> <now>");
const { factory } = fakeFactory({ c: new FakeTracker([{ id: "s-todo", name: "Todo" }]) });
const workerScript = join(import.meta.dir, "tick-orphans-nonuuid.worker.ts");

const deps: CliDeps = {
  clock: new FakeClock(Number(now)),
  env: { HOME: home, K: "key" },
  cwd: "/nonexistent",
  out: () => {},
  err: (t) => process.stderr.write(t),
  which: () => null,
  tracker: factory,
  reviewer: () => {
    throw new Error("no reviewer");
  },
  verifyResults: storedVerifyResults,
  runner: () => new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" })),
  git: gitRunner,
  codeHost: () => {
    throw new Error("no code host");
  },
  readStdin: async () => "",
  transport: {
    exec: async (_alias, argv, opts) => {
      const res = await run(
        {
          cmd: process.execPath,
          args: [workerScript, wdir, argv[2] ?? ""],
          purpose: "test: one devd worker call",
          timeoutMs: opts.timeoutMs,
          env: childEnv(wdir),
          ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
        },
        { clock: realClock, logger: new MemoryLogger(realClock) },
      );
      if (res.ok) return res;
      return err({ kind: "invalid-request", detail: describeRunError(res.error) });
    },
  },
  tick: {
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    },
  },
};
process.exit(await main(["tick"], deps));
