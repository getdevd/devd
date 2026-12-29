/** A `.bun-version` pin that differs from the HQ Bun is told to the EM once, with the fix. */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import type { MachineDeps } from "../../../src/sessions/machine.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Loads the rule inside each test, so a base without it fails by assertion. */
async function bunPin(ctx: TickCtx, project: string): Promise<void> {
  const mod = await import("../../../src/tick/bun-pin.ts").catch(() => null);
  expect(mod?.bunPin).toBeDefined();
  await mod?.bunPin(ctx, project);
}

const realSpawn: unknown = Reflect.get(Bun, "spawn");
afterEach(() => {
  Reflect.set(Bun, "spawn", realSpawn);
});

const stream = (text: string) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(text));
      c.close();
    },
  });

/** Every command the process spawn path was asked to start. */
const spawned: string[][] = [];

/** Replaces Bun.spawn: the unit tier starts no process, so git answers from a stub. */
function fakeGit(): void {
  spawned.length = 0;
  Reflect.set(Bun, "spawn", (argv: string[]) => {
    spawned.push(argv);
    const dir = argv[2] ?? "";
    const out = argv.includes("--show-toplevel") ? dir : join(dir, ".git");
    return {
      pid: 2_147_483_646,
      stdout: stream(`${out}\n`),
      stderr: stream(""),
      exited: Promise.resolve(0),
      exitCode: 0,
      signalCode: null,
    };
  });
}

const never = async (): Promise<never> => {
  throw new Error("no such call");
};

type Seen = { exitCode: number | null; output: string } | "throw";

function rig() {
  fakeGit();
  const dir = tempDir();
  const clock = new FakeClock(Date.UTC(2026, 10, 27, 12));
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const told: string[] = [];
  const runner = new StubRunner();
  const calls = { exec: 0, probe: 0 };
  const hq: { seen: Seen } = { seen: { exitCode: 0, output: "1.4.3\n" } };
  const repo = (name: string, pin: string): string => {
    const root = join(dir, name);
    mkdirSync(root, { recursive: true });
    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, ".bun-version"), `${pin}\n`);
    return root;
  };
  const machine: MachineDeps = {
    clock,
    logger: new MemoryLogger(clock),
    env: { HOME: dir },
    which: () => null,
    probe: fakeProbe({
      bunVersion: async () => {
        calls.probe += 1;
        if (hq.seen === "throw") throw new Error("probe broke");
        return hq.seen;
      },
    }),
  };
  /** A fresh context each call: one tick pass. */
  const ctx = (config: Config): TickCtx => ({
    config,
    env: { HOME: dir },
    tracker: fakeFactory({}).factory,
    store,
    machine,
    exec: async () => {
      calls.exec += 1;
      throw new Error("no exec");
    },
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner, lockDir: dir, rolesDir: dir },
    version: "0",
    seams: { scan: never, raiseCap: never, spawn: never, worker: { live: never, stopUnit: never } },
    tell: async (argv) => {
      told.push(argv.join(" "));
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  });
  const configOf = (repos: Record<string, string>): Config => ({
    projects: Object.fromEntries(Object.entries(repos).map(([k, repo]) => [k, { repo }])),
  });
  const one = (pin: string): Config => configOf({ p: repo("p", pin) });
  return { ctx, told, calls, hq, repo, one, configOf, runner, dir };
}

test("a mismatch sends one EM message with both versions and the fix, and installs nothing", async () => {
  const { ctx, told, calls, runner, one } = rig();
  await bunPin(ctx(one("1.4.4")), "p");
  expect(told).toHaveLength(1);
  expect(told[0]).toStartWith("tell em ");
  for (const s of ["1.4.3", "1.4.4", 'bash -s "bun-v1.4.4"']) expect(told[0]).toContain(s);
  expect(calls.exec).toBe(0);
  // Only the git lookups of the check start a process; nothing installs.
  expect(spawned.every((argv) => argv[0] === "git")).toBe(true);
  expect(runner.detached).toEqual([]);
  expect(runner.resumes).toEqual([]);
});

test("the same mismatch tells once, a new pin tells again, and a clear then a return tells again", async () => {
  const { ctx, told, hq, repo, configOf } = rig();
  const root = repo("p", "1.4.4");
  const config = configOf({ p: root });
  for (let i = 0; i < 3; i++) await bunPin(ctx(config), "p");
  expect(told).toHaveLength(1);
  writeFileSync(join(root, ".bun-version"), "1.4.5\n");
  await bunPin(ctx(config), "p");
  expect(told).toHaveLength(2);
  hq.seen = { exitCode: 0, output: "1.4.5" };
  await bunPin(ctx(config), "p");
  expect(told).toHaveLength(2);
  hq.seen = { exitCode: 0, output: "1.4.3" };
  await bunPin(ctx(config), "p");
  expect(told).toHaveLength(3);
});

test("a match sends nothing", async () => {
  const { ctx, told, one } = rig();
  await bunPin(ctx(one("1.4.3")), "p");
  expect(told).toEqual([]);
});

test("two projects tell one message each and read the HQ Bun once", async () => {
  const { ctx, told, calls, repo, configOf } = rig();
  const config = configOf({ a: repo("a", "1.4.4"), b: repo("b", "1.5.0") });
  const pass = ctx(config);
  await bunPin(pass, "a");
  await bunPin(pass, "b");
  expect(told).toHaveLength(2);
  expect(told[0]).toContain("1.4.4");
  expect(told[1]).toContain("1.5.0");
  expect(calls.probe).toBe(1);
});

test("a probe with no Bun or one that throws sends nothing, and a later pass still tells", async () => {
  const { ctx, told, hq, one } = rig();
  const config = one("1.4.4");
  hq.seen = { exitCode: null, output: "bun is not on the session PATH" };
  await bunPin(ctx(config), "p");
  hq.seen = "throw";
  await bunPin(ctx(config), "p");
  expect(told).toEqual([]);
  hq.seen = { exitCode: 0, output: "1.4.3" };
  await bunPin(ctx(config), "p");
  expect(told).toHaveLength(1);
});
