import { afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Cancel, FakeClock } from "../../../src/core/clock.ts";
import { RepoConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import type { Ctx, VerifyError } from "../../../src/verify/verify.ts";
import { tempDir } from "../../helpers/tmp.ts";

const TIMEOUT_MS = 300;
const REPAIR = "; rerun the fix-check command locally on the indicated checkout to inspect details";

/** A clock on which the command timeout fires at once, so the running command is killed by it. */
class ExpiringClock extends FakeClock {
  override timer(ms: number, fn: () => void): Cancel {
    if (ms === TIMEOUT_MS) {
      fn();
      return () => {};
    }
    return super.timer(ms, fn);
  }
}

async function loaded() {
  const mod = await import("../../../src/verify/verify.ts").catch(() => null);
  expect(mod?.repoCommand).toBeDefined();
  expect(mod?.buildCommand).toBeDefined();
  expect(mod?.stepCommand).toBeDefined();
  expect(mod?.reportRun).toBeDefined();
  if (mod === null) throw new Error("verify.ts did not load");
  return mod;
}

const realSpawn: unknown = Reflect.get(Bun, "spawn");
afterEach(() => {
  Reflect.set(Bun, "spawn", realSpawn);
});

const stream = () =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.close();
    },
  });

/** A process that ends at once with this exit code or by SIGKILL. */
function fakeSpawn(exitCode: number | null) {
  Reflect.set(Bun, "spawn", () => ({
    pid: 2_147_483_646,
    stdout: stream(),
    stderr: stream(),
    exited: Promise.resolve(exitCode),
    exitCode,
    signalCode: exitCode === null ? "SIGKILL" : null,
  }));
}

function context(load: number, cores: number, timeoutMs = TIMEOUT_MS) {
  const clock = new ExpiringClock(1_000);
  const root = tempDir("timeout-text-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  const store = Store.open(join(root, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const ctx: Ctx = {
    deps: {
      clock,
      logger: new MemoryLogger(clock),
      env: {},
      store: store.value,
      lockDir: root,
      notice: () => {},
      loadAverage: () => load,
      cores,
    },
    root,
    config: RepoConfig.parse({
      lint: ["true"],
      test: ["true"],
      test_report: ".devd/junit.xml",
      command_timeout_ms: timeoutMs,
    }),
  };
  return ctx;
}

const detailOf = (e: VerifyError | null) => (e !== null && "detail" in e ? e.detail : null);
const limit = (step: string, load: string, cores: number) =>
  `${step} timed out after ${TIMEOUT_MS} ms (limit command_timeout_ms; host load ${load} on ${cores} cores)`;

test("a test command that times out names the step, the limit and the load", async () => {
  const { repoCommand } = await loaded();
  fakeSpawn(null);
  const e = await repoCommand(context(7.5, 4), "test");
  expect(detailOf(e)).toBe(limit("verify: the repo's test command", "7.5", 4));
});

test("a lint command that times out prints the load it read", async () => {
  const { repoCommand } = await loaded();
  fakeSpawn(null);
  const e = await repoCommand(context(0.3, 8), "lint");
  expect(detailOf(e)).toBe(limit("verify: the repo's lint command", "0.3", 8));
});

test("a build command that times out names the build step", async () => {
  const { buildCommand } = await loaded();
  fakeSpawn(null);
  const e = await buildCommand(context(1.0, 4), ["true"]);
  expect(detailOf(e)).toBe(limit("verify: the repo's build command", "1.0", 4));
});

test("a fix-check command that times out names the step and keeps the advice", async () => {
  const { reportRun } = await loaded();
  fakeSpawn(null);
  const ctx = context(2, 4);
  const res = await reportRun(ctx, "head", ctx.root, { command: ["true"], test_files: [] });
  expect(res.ok).toBe(false);
  const detail = res.ok ? null : detailOf(res.error);
  expect(detail).toBe(limit("verify: the fix check, HEAD run", "2.0", 4) + REPAIR);
});

type Kind = "lint-failed" | "targeted-failed" | "e2e-failed";
const STAGES: [Kind, string][] = [
  ["lint-failed", "setup"],
  ["targeted-failed", "targeted test"],
  ["e2e-failed", "e2e"],
];

for (const [kind, name] of STAGES) {
  test(`a ${name} stage command that times out names the stage`, async () => {
    const { stepCommand } = await loaded();
    fakeSpawn(null);
    const e = await stepCommand(context(1.5, 2), ["true"], kind);
    expect(detailOf(e)).toBe(limit(`verify: the ${name} command`, "1.5", 2));
  });
}

test("a step that exits non-zero without a timeout keeps its exit-code detail", async () => {
  const { stepCommand } = await loaded();
  fakeSpawn(1);
  const e = await stepCommand(context(9, 2, 20_000), ["true"], "lint-failed");
  expect(detailOf(e)).toBe("the setup command exited with code 1");
});

test("a timeout whose load read fails says load unknown and keeps the failure kind", async () => {
  const { repoCommand } = await loaded();
  fakeSpawn(null);
  const base = context(0, 4);
  const ctx: Ctx = {
    ...base,
    deps: {
      ...base.deps,
      loadAverage: () => {
        throw new Error("no load");
      },
    },
  };
  const e = await repoCommand(ctx, "test").catch(() => null);
  expect(e?.kind).toBe("tests-failed");
  expect(detailOf(e)).toBe(
    `verify: the repo's test command timed out after ${TIMEOUT_MS} ms (limit command_timeout_ms; load unknown)`,
  );
});

test("the step names of different timeouts are all different", async () => {
  const { repoCommand, buildCommand, stepCommand } = await loaded();
  fakeSpawn(null);
  const names = [
    detailOf(await repoCommand(context(1, 2), "lint")),
    detailOf(await repoCommand(context(1, 2), "test")),
    detailOf(await buildCommand(context(1, 2), ["true"])),
    detailOf(await stepCommand(context(1, 2), ["true"], "e2e-failed")),
  ].map((d) => (d ?? "").split(" timed out")[0]);
  expect(new Set(names).size).toBe(names.length);
});
