import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import * as worktrees from "../../../src/sessions/worktrees.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const spies: { mockRestore(): void }[] = [];
afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore();
});

function depsOf(home: string, transport: Transport | undefined): CliDeps {
  const { factory } = fakeFactory({});
  return {
    clock: new FakeClock(5_000),
    env: { HOME: home },
    cwd: home,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("not used");
    },
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: () => NO_GIT,
    codeHost: () => {
      throw new Error("not used");
    },
    readStdin: async () => "",
    ...(transport === undefined ? {} : { transport }),
  };
}

const SWEEP = ["worktree", "sweep", "--once"];
const SSH = { host: "vm.tail.net", user: "dev", key: "/keys/id" };

function writeConfig(home: string, machines: boolean, worker = false): void {
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-sonnet-5-5",
      projects: { p1: { repo: "/r/o/one" } },
      ...(machines ? { machines: { vm2: { slots: 1, ssh: SSH } } } : {}),
      ...(worker ? { hq: SSH } : {}),
    }),
  );
}

/** Runs `devd worktree sweep --once` and returns the transport the landed-worktree sweep received. */
async function sweepTransport(machines: boolean, transport: Transport | undefined) {
  const home = tempDir("devd-sessions-sweep-");
  writeConfig(home, machines);
  const seen: unknown[] = [];
  spies.push(
    spyOn(worktrees, "removeLandedWorktrees").mockImplementation(async (d) => {
      seen.push(d.transport);
      return { removed: [], warnings: [] };
    }),
  );
  expect(await main(SWEEP, depsOf(home, transport))).toBe(0);
  expect(seen).toHaveLength(1);
  return seen[0];
}

/** Runs `devd worktree sweep --once` and counts the calls of the landed-worktree sweep. */
async function sweepCalls(worker: boolean): Promise<number> {
  const home = tempDir("devd-sessions-sweep-");
  writeConfig(home, false, worker);
  let calls = 0;
  spies.push(
    spyOn(worktrees, "removeLandedWorktrees").mockImplementation(async () => {
      calls += 1;
      return { removed: [], warnings: [] };
    }),
  );
  expect(await main(SWEEP, depsOf(home, undefined))).toBe(worker ? 2 : 0);
  return calls;
}

describe("devd worktree sweep runs on HQ only", () => {
  test("on HQ the sweep runs once", async () => {
    expect(await sweepCalls(false)).toBe(1);
  });

  test("on a worker (config.hq set) the sweep does not run", async () => {
    expect(await sweepCalls(true)).toBe(0);
  });
});

describe("devd worktree sweep", () => {
  const given: Transport = { exec: async () => err({ kind: "unreachable", detail: "x" }) };

  test("with machines, the sweep gets the transport the command was given", async () => {
    expect(await sweepTransport(true, given)).toBe(given);
  });

  test("with machines and no given transport, the sweep gets the machine transport", async () => {
    expect(await sweepTransport(true, undefined)).toBeDefined();
  });

  test("with no machines, the sweep gets no transport", async () => {
    expect(await sweepTransport(false, undefined)).toBeUndefined();
  });
});
