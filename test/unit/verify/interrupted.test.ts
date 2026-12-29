import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { type Cancel, FakeClock } from "../../../src/core/clock.ts";
import { RepoConfig } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import type { Ctx, VerifyError, VerifyOutcome } from "../../../src/verify/verify.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

const TIMEOUT_MS = 300;

/** A clock on which the command timeout fires at once, so a running command is killed by it. */
class ExpiringClock extends FakeClock {
  override timer(ms: number, fn: () => void): Cancel {
    if (ms === TIMEOUT_MS) {
      fn();
      return () => {};
    }
    return super.timer(ms, fn);
  }
}

/** Loaded inside each test so a base without the code fails by assertion. */
async function loaded() {
  const mod = await import("../../../src/verify/verify.ts");
  expect(mod.repoCommand).toBeDefined();
  expect(mod.reportRun).toBeDefined();
  return mod;
}

type Which = "lint" | "test" | "fix-check";
const WHICH: Which[] = ["lint", "test", "fix-check"];
const COUNTED_KIND: Record<Which, VerifyError["kind"]> = {
  lint: "lint-failed",
  test: "tests-failed",
  "fix-check": "no-proof",
};

const sh = (script: string): [string, ...string[]] => ["sh", "-c", script];

/** Swapped for a fake in each test. A process that ended with this exit code or signal. Its pid is far above any real one. */
type Ending = { exitCode: number | null; signalCode: string | null };
const realSpawn: unknown = Reflect.get(Bun, "spawn");
const stream = (text = "") =>
  new ReadableStream<Uint8Array>({
    start(c) {
      if (text !== "") c.enqueue(new TextEncoder().encode(text));
      c.close();
    },
  });

function fakeSpawn(ending: Ending, stderr = "", onSpawn: () => void = () => {}) {
  Reflect.set(Bun, "spawn", () => {
    onSpawn();
    return {
      pid: 2_147_483_646,
      stdout: stream(),
      stderr: stream(stderr),
      exited: Promise.resolve(ending.exitCode),
      ...ending,
    };
  });
}

afterEach(() => {
  Reflect.set(Bun, "spawn", realSpawn);
});

const TERM: Ending = { exitCode: null, signalCode: "SIGTERM" };
const KILL: Ending = { exitCode: null, signalCode: "SIGKILL" };
const EXIT_1: Ending = { exitCode: 1, signalCode: null };

/** Runs `script` as the lint, test or fix-check command and returns the error, if any. */
async function runAs(
  which: Which,
  ending: Ending,
  timeoutMs = 20_000,
  stderr = "",
  report?: string,
  side: "base" | "head" = "head",
) {
  const script = "true";
  const clock = new ExpiringClock(1_000);
  const { repoCommand, reportRun } = await loaded();
  const root = tempDir("interrupted-");
  const dir = side === "base" ? join(root, "temporary-base") : root;
  mkdirSync(join(dir, ".devd"), { recursive: true });
  fakeSpawn(ending, stderr, () => {
    if (report !== undefined) writeFileSync(join(dir, ".devd/junit.xml"), report);
  });
  const config = RepoConfig.parse({
    lint: sh(which === "lint" ? script : "true"),
    test: sh(which === "test" ? script : "true"),
    test_report: ".devd/junit.xml",
    command_timeout_ms: timeoutMs,
  });
  const store = Store.open(join(root, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const ctx: Ctx = {
    deps: {
      clock: clock,
      logger: new MemoryLogger(clock),
      env: {},
      store: store.value,
      lockDir: root,
      notice: () => {},
    },
    root,
    config,
  };
  if (which === "fix-check") {
    const res = await reportRun(ctx, side, dir, {
      command: sh(script),
      test_files: [],
    });
    if (side === "base") rmSync(dir, { recursive: true, force: true });
    return res.ok ? null : res.error;
  }
  return repoCommand(ctx, which);
}

const detailOf = (e: VerifyError | null) => (e !== null && "detail" in e ? e.detail : null);

describe("a command killed by a signal is interrupted", () => {
  test("a lint command ended by SIGTERM", async () => {
    const e = await runAs("lint", TERM);
    expect(e?.kind).toBe("interrupted");
    expect(detailOf(e)).toBe("the lint command was killed by SIGTERM");
  });

  test("a test command ended by SIGKILL", async () => {
    const e = await runAs("test", KILL);
    expect(e?.kind).toBe("interrupted");
    expect(detailOf(e)).toBe("the test command was killed by SIGKILL");
  });

  test("a fix-check command ended by SIGTERM", async () => {
    const e = await runAs("fix-check", TERM);
    expect(e?.kind).toBe("interrupted");
    expect(detailOf(e)).toBe("the fix-check command was killed by SIGTERM");
  });
});

describe("the counted kinds stay", () => {
  for (const which of WHICH) {
    test(`a ${which} command that times out is a counted failure`, async () => {
      const e = await runAs(which, KILL, TIMEOUT_MS);
      expect(e?.kind).toBe(COUNTED_KIND[which]);
      expect(detailOf(e)).toContain("timed out");
    });

    test(`a ${which} command that exits with code 1 is a counted failure`, async () => {
      const e = await runAs(which, EXIT_1);
      expect(e?.kind).toBe(COUNTED_KIND[which]);
    });
  }
});

test("only the documented verification failure kinds consume attempts", async () => {
  const { VERIFY_COUNTS } = await import("../../../src/cli/verify.ts");
  expect(
    Object.entries(VERIFY_COUNTS)
      .filter(([, counted]) => counted)
      .map(([kind]) => kind)
      .sort(),
  ).toEqual(["fails-on-head", "no-proof", "passes-on-base", "tests-failed", "tree-changed"]);
});

test("fix-check no-proof identifies timeout and missing report without exposing output", async () => {
  const timed = await runAs("fix-check", KILL, TIMEOUT_MS);
  expect(timed?.kind).toBe("no-proof");
  if (timed?.kind !== "no-proof") throw new Error("expected no-proof");
  expect(timed.subtype).toBe("timeout");
  const absent = await runAs("fix-check", EXIT_1, 20_000, "synthetic-sensitive-stderr");
  expect(absent?.kind).toBe("no-proof");
  if (absent?.kind !== "no-proof") throw new Error("expected no-proof");
  expect(absent.subtype).toBe("absent-report");
  expect(absent.detail).toContain(
    "rerun the fix-check command locally on the indicated checkout to inspect details",
  );
  expect(absent.detail).toContain("exited with code 1");
  expect(JSON.stringify(absent)).not.toContain("synthetic-sensitive-stderr");
});

const INTERRUPTED = (which: string, signal = "SIGTERM"): VerifyError => ({
  kind: "interrupted",
  detail: `the ${which} command was killed by ${signal}`,
  output: "",
});
const NO_PROOF: VerifyError = { kind: "no-proof", side: "base", detail: "no test ran" };

let home: string;
let check: string;
let next: VerifyError;

beforeEach(() => {
  home = tempDir("interrupted-cli-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      verify_failure_limit: 3,
      projects: { p: { repo: home } },
    }),
  );
  check = join(home, "check.json");
  writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
});

async function verify() {
  await loaded();
  let err = "";
  const never = (what: string) => () => {
    throw new Error(`devd verify never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: markCheckout(home),
    out: () => {},
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    verifyCard: async (): Promise<VerifyOutcome> => ({ result: null, error: next }),
  };
  const code = await main(["verify", "--card", "A-1", "--check", check], deps);
  return { code, err };
}

function budget() {
  const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_000));
  if (!s.ok) throw new Error(s.error.kind);
  try {
    return s.value.verifyBudget(CardId.parse("A-1"), 3);
  } finally {
    s.value.close();
  }
}

const CASES: [Which, string][] = [
  ["lint", "SIGTERM"],
  ["test", "SIGKILL"],
  ["fix-check", "SIGTERM"],
];

describe("devd verify and an interrupted run", () => {
  test("three interrupted runs leave two failures; the next counted failure blocks", async () => {
    next = NO_PROOF;
    await verify();
    await verify();
    expect(budget().failures).toBe(2);
    next = INTERRUPTED("test");
    for (let i = 0; i < 3; i++) await verify();
    expect(budget().failures).toBe(2);
    expect(budget().blocked).toBe(false);
    next = NO_PROOF;
    await verify();
    expect(budget().failures).toBe(3);
    expect(budget().blocked).toBe(true);
  });

  for (const [which, signal] of CASES) {
    test(`prints the detail of an interrupted ${which} run on stderr`, async () => {
      next = INTERRUPTED(which, signal);
      const res = await verify();
      expect(res.err).toContain(`the ${which} command was killed by ${signal}`);
    });
  }
});

test("historical no-proof remains unknown and reports the permitted next action", async () => {
  next = NO_PROOF;
  const first = await verify();
  expect(first.err).toContain("no-proof (unknown, base)");
  expect(first.err).toContain("stage 1 (static); side: base");
  expect(first.err).toContain("counted: yes; failed 1, running 0, limit 3");
  expect(first.err).toContain("next: correct the issue and rerun verification");
  await verify();
  const blocked = await verify();
  expect(blocked.err).toContain("counted: yes; failed 3, running 0, limit 3");
  expect(blocked.err).toContain("next: ask a TL or EM to reset the verification budget");
});

test("interrupted verification reports that no failure was counted", async () => {
  next = INTERRUPTED("test");
  const result = await verify();
  expect(result.err).toContain("counted: no; failed 0, running 0, limit 3");
  expect(result.err).toContain("side: unknown");
  expect(result.err).toContain("next: rerun verification when ready");
});

test("a process with neither an exit code nor a signal stays explicitly unknown", async () => {
  const e = await runAs("fix-check", { exitCode: null, signalCode: null });
  expect(e?.kind).toBe("no-proof");
  if (e?.kind !== "no-proof") throw new Error("expected no-proof");
  expect(e.subtype).toBe("no-exit-or-signal");
  expect(e.side).toBe("head");
});

test("trackerless verification preserves counts when local limit rises", async () => {
  next = NO_PROOF;
  for (let i = 0; i < 3; i++) await verify();
  const blocked = await verify();
  expect(blocked.err).toContain("blocked after 3 failed verifies");
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ verify_failure_limit: 10 }));
  const resumed = await verify();
  expect(resumed.err).toContain("counted: yes; failed 4, running 0, limit 10");
  expect(budget().failures).toBe(4);
});

test("a missing local limit defaults to ten and invalid limits refuse", async () => {
  writeFileSync(join(home, ".devd", "config.json"), "{}");
  next = NO_PROOF;
  for (let i = 0; i < 9; i++) await verify();
  const tenth = await verify();
  expect(tenth.err).toContain("counted: yes; failed 10, running 0, limit 10");
  expect((await verify()).err).toContain("blocked after 10 failed verifies");
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ verify_failure_limit: 0 }));
  expect((await verify()).code).toBe(2);
  expect(budget().failures).toBe(10);
});

test("a busy host suggests waiting and does not count a failure", async () => {
  next = { kind: "host-loaded", output: "" };
  const result = await verify();
  expect(result.err).toContain("counted: no; failed 0");
  expect(result.err).toContain("wait for host load to fall, then rerun verification");
});

test("a blocked attempt discloses its count and that no stage started", async () => {
  next = NO_PROOF;
  for (let i = 0; i < 3; i++) await verify();
  const result = await verify();
  expect(result.err).toContain(
    "stage not started; side: unknown; counted: no; failed 3, running 0, limit 3",
  );
  expect(result.err).toContain("a human resets it with devd verify --reset A-1");
  expect(result.err).toContain(
    "next: ask a TL or EM to reset, or run devd verify --request-reset A-1 --cause <cause>",
  );
});
