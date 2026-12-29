import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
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

/** Runs one verify. The load is 1.0 at start, 3.5 at the 10 s sample and 0.5 at the end. */
async function runOne(extra: Record<string, unknown>) {
  const root = tempDir("attempt-load-");
  const home = tempDir("attempt-load-home-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({ lint: ["stub-lint"], test: ["stub-test"], test_report: ".devd/junit.xml" }),
  );
  const check = join(home, "check.json");
  writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
  const clock = new FakeClock(1_000);
  let spawned = 0;
  Reflect.set(Bun, "spawn", (argv: string[]) => {
    // The first command makes the 10 s sample fall due; the second ends the run after the load fell.
    const [cmd = "", ...args] = argv;
    if (cmd !== "git") spawned += 1;
    if (cmd !== "git" && spawned === 1) clock.advance(10_000);
    if (cmd !== "git" && spawned === 2) clock.advance(2_000);
    const out = cmd === "git" ? gitAnswer(args, root) : "";
    const code = cmd === "stub-lint" ? 1 : 0;
    return {
      pid: 2_147_483_646,
      stdout: stream(out),
      stderr: stream(""),
      exited: Promise.resolve(code),
      exitCode: code,
      signalCode: null,
    };
  });
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const { verifyCard } = await import("../../../src/verify/verify.ts");
  expect(verifyCard).toBeDefined();
  try {
    const deps = {
      clock,
      logger: new MemoryLogger(clock),
      env: {},
      store: store.value,
      lockDir: join(home, "locks"),
      notice: () => {},
      loadAverage: () => (clock.now() < 11_000 ? 1.0 : clock.now() < 12_000 ? 3.5 : 0.5),
      ...extra,
    };
    await verifyCard({ card: CardId.parse("MOX-1"), checkPath: check, cwd: root }, deps);
    return store.value.eventsOfKind("verify.attempt")[0]?.data;
  } finally {
    store.value.close();
  }
}

test("the event holds the machine, type, cpus, start load and peak load", async () => {
  const data = await runOne({ machineName: "box-1", machineType: async () => "c4d-standard-8" });
  expect(data?.machine).toBe("box-1");
  expect(data?.machine_type).toBe("c4d-standard-8");
  expect(data?.cpus).toBe(availableParallelism());
  expect(data?.load_start).toBe(1.0);
  expect(data?.load_peak).toBe(3.5);
});

test("an unknown machine type leaves the field out", async () => {
  const data = await runOne({ machineName: "box-2", machineType: async () => null });
  expect(data?.machine).toBe("box-2");
  expect("machine_type" in (data ?? {})).toBe(false);
});
