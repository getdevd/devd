import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { tellCommandWith } from "../../../src/cli/messages.ts";
import { main } from "../../../src/cli/router.ts";
import * as command from "../../../src/cli/verify.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { passedEnv } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { timedGate } from "../../../src/verify/timed-gate.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

const WAIT_MS = 1200;

async function waiting(failure: "none" | "code" | "throw" = "none") {
  const home = tempDir();
  const dir = join(home, ".devd");
  mkdirSync(dir);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ machines: { hq: { slots: 4 } } }));
  const check = join(dir, "check.json");
  writeFileSync(check, JSON.stringify({ no_behaviour: "test fixture" }));
  const clock = new FakeClock();
  const path = join(dir, "held.lock");
  const holder = await acquireLock(path, { timeoutMs: 0 }, { clock });
  if (!holder.ok) throw new Error("fixture lock unavailable");
  let sleeps = 0;
  const pollingClock = {
    ...clock,
    now: () => clock.now(),
    timer: (ms: number, fn: () => void) => clock.timer(ms, fn),
    sleep: async (ms: number) => {
      sleeps++;
      await clock.sleep(ms);
    },
  };
  const delivered: string[] = [];
  const launched: number[] = [];
  const err: string[] = [];
  const never = () => {
    throw new Error("unexpected external effect");
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: markCheckout(home),
    out: () => {},
    err: (line) => err.push(line),
    which: () => null,
    tracker: never,
    reviewer: never,
    verifyResults: storedVerifyResults,
    runner: never,
    git: gitRunner,
    codeHost: never,
    readStdin: async () => "",
    detachRecovery: (id) => launched.push(id),
    verifyCard: async (_input, verifyDeps) => {
      const result = await timedGate(
        {
          clock: pollingClock,
          limitMs: 150,
          acquire: () =>
            acquireLock(path, { timeoutMs: WAIT_MS, pollMs: 100 }, { clock: pollingClock }),
          notice: verifyDeps.notice,
          onTimeout: verifyDeps.onGateTimeout ?? (async () => {}),
        },
        async () => {
          throw new Error("waiter started tests");
        },
        async (value) => value,
      );
      if (result.ok || result.error.kind !== "held")
        throw new Error("waiter unexpectedly acquired");
      return {
        result: null,
        error: {
          kind: "gate-busy",
          holderCard: null,
          holderPid: process.pid,
          heldMs: 1200,
          waitedMs: result.error.waitedMs,
        },
      };
    },
  };
  const realTell = tellCommandWith(async (_deps, _verb, target) => {
    delivered.push(target);
  });
  const tell: typeof realTell = async (args, callDeps) => {
    if (failure === "throw") throw new Error("transport unavailable");
    if (failure === "code") return 1;
    return realTell(args, callDeps);
  };
  try {
    expect(command.verifyCommandWithTell).toBeDefined();
    const code = await command.verifyCommandWithTell(tell)(
      ["--card", "MOX-1", "--check", check],
      deps,
    );
    const children: number[] = [];
    for (const id of launched)
      children.push(
        await main(["tell-recover", String(id)], { ...deps, env: passedEnv(deps.env) }),
      );
    const opened = Store.open(join(dir, "devd.db"), clock);
    if (!opened.ok) throw new Error("store");
    const messages = opened.value.messagesOf(["em"]);
    opened.value.close();
    return { code, delivered, launched, children, messages, err: err.join(""), sleeps };
  } finally {
    holder.value.release();
  }
}

test("many lock polls queue one notice to em without launching recovery", async () => {
  const result = await waiting();
  expect(result.code).toBe(1);
  expect(result.sleeps).toBe(12);
  expect(result.delivered).toEqual([]);
  expect(result.launched).toEqual([]);
  expect(result.children).toEqual([]);
  expect(result.messages).toHaveLength(1);
  expect(result.messages[0]?.to_addr).toBe("em");
  expect(result.messages[0]?.text).toContain("gate lock wait");
  expect(result.err).toContain("gate-busy");
});

for (const failure of ["code", "throw"] satisfies ("code" | "throw")[]) {
  test(`notice ${failure} failure is reported without replacing gate-busy`, async () => {
    const result = await waiting(failure);
    expect(result.code).toBe(1);
    expect(result.err).toContain("failed to notify EM");
    expect(result.err).toContain("gate-busy");
    expect(result.delivered).toEqual([]);
    expect(result.launched).toEqual([]);
    expect(result.children).toEqual([]);
    expect(result.sleeps).toBe(12);
  });
}
