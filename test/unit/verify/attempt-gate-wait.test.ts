import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HEAD = "a".repeat(40);
const TREE = "c".repeat(40);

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

function gitAnswer(args: readonly string[], root: string): string {
  switch (args[0]) {
    case "rev-parse":
      if (args.includes("--show-toplevel")) return root;
      if (args.includes("--git-common-dir")) return join(root, ".git");
      if (args.includes("--quiet")) return "";
      if (args.includes("HEAD^{tree}")) return TREE;
      return HEAD;
    case "merge-base":
      return "b".repeat(40);
    default:
      return "";
  }
}

/** Runs one verify that waits `waitMs` at a gate another card holds, then runs for `runMs`. */
async function runWaiting(waitMs: number, runMs: number) {
  const root = tempDir("gate-wait-");
  const home = tempDir("gate-wait-home-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({ lint: ["stub-lint"], test: ["stub-test"], test_report: ".devd/junit.xml" }),
  );
  const check = join(home, "check.json");
  writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
  const fake = new FakeClock(1_000);
  const lockDir = join(home, "locks");
  mkdirSync(lockDir, { recursive: true });
  const held = await acquireLock(
    join(lockDir, "verify-gate-machine.lock"),
    { timeoutMs: 0 },
    { clock: fake, label: "A-1", limitMs: 3_600_000 },
  );
  if (!held.ok) throw new Error("the holder did not take the gate");
  const releaseAt = fake.now() + waitMs;
  // The waiter's sleeps move the clock; the holder lets go once the wait has passed.
  const clock = {
    now: () => fake.now(),
    timer: (ms: number, fn: () => void) => fake.timer(ms, fn),
    sleep: async (ms: number) => {
      await fake.sleep(ms);
      if (fake.now() >= releaseAt) held.value.release();
    },
  };
  let ran = false;
  Reflect.set(Bun, "spawn", (argv: string[]) => {
    const [cmd = "", ...args] = argv;
    if (cmd !== "git" && !ran) {
      ran = true;
      fake.advance(runMs);
    }
    const out = cmd === "git" ? gitAnswer(args, root) : "";
    return {
      pid: 2_147_483_646,
      stdout: stream(out),
      stderr: stream(""),
      exited: Promise.resolve(0),
      exitCode: 0,
      signalCode: null,
    };
  });
  const store = Store.open(join(home, "devd.db"), fake);
  if (!store.ok) throw new Error(store.error.kind);
  const { verifyCard } = await import("../../../src/verify/verify.ts");
  try {
    const deps = {
      clock,
      logger: new MemoryLogger(fake),
      env: {},
      store: store.value,
      lockDir,
      notice: () => {},
      // 9 while the verify waits at the gate; 2 once it runs.
      loadAverage: () => (fake.now() < releaseAt ? 9 : 2),
    };
    await verifyCard({ card: CardId.parse("MOX-1"), checkPath: check, cwd: root }, deps);
    return store.value.eventsOfKind("verify.attempt")[0]?.data;
  } finally {
    store.value.close();
  }
}

test("the event separates the gate wait from the run and the load of the run only", async () => {
  const data = await runWaiting(600_000, 300_000);
  expect(data?.gate_wait_ms).toBe(600_000);
  expect(data?.run_ms).toBe(300_000);
  expect(data?.load_start).toBe(2);
  expect(data?.load_peak).toBe(2);
  expect(data?.duration_ms).toBeGreaterThanOrEqual(900_000);
});
