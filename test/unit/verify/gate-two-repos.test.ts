import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { gateKey } from "../../../src/verify/timed-gate.ts";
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

function gitAnswer(args: readonly string[], root: string, origin: string): string {
  switch (args[0]) {
    case "rev-parse":
      if (args.includes("--show-toplevel")) return root;
      if (args.includes("--git-common-dir")) return join(root, ".git");
      if (args.includes("--quiet")) return "";
      if (args.includes("HEAD^{tree}")) return TREE;
      return HEAD;
    case "config":
      return origin;
    case "merge-base":
      return "b".repeat(40);
    default:
      return "";
  }
}

function repoOf(prefix: string): string {
  const root = tempDir(prefix);
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({ lint: ["stub-lint"], test: ["stub-test"], test_report: ".devd/junit.xml" }),
  );
  return root;
}

test("gateKey is one value for every repo of the machine", () => {
  expect(gateKey("git@github.com:a/one.git", "/x/one")).toBe(
    gateKey("https://example.com/b/two", "/y/two"),
  );
});

test("two repos with different origins share one gate: the second waits for the first", async () => {
  const rootA = repoOf("gate-a-");
  const rootB = repoOf("gate-b-");
  const home = tempDir("gate-shared-home-");
  const check = join(home, "check.json");
  writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
  const clock = new FakeClock(1_000);
  const log: string[] = [];
  let finishA: () => void = () => {};
  const aEnds = new Promise<number>((resolve) => {
    finishA = () => {
      if (log.includes("end A")) return;
      log.push("end A");
      resolve(0);
    };
  });
  const sides = {
    A: { root: rootA, origin: "git@github.com:a/one.git" },
    B: { root: rootB, origin: "https://example.com/b/two" },
  };
  Reflect.set(Bun, "spawn", (argv: string[], opts?: { cwd?: string }) => {
    const [cmd = "", ...args] = argv;
    const side = (opts?.cwd ?? "").startsWith(rootA) ? "A" : "B";
    const { root, origin } = sides[side];
    if (cmd !== "git") log.push(`start ${side}`);
    // Without a shared gate B runs at once: A then ends, so the test fails and does not hang.
    if (cmd !== "git" && side === "B") finishA();
    const blocked = cmd !== "git" && side === "A";
    return {
      pid: 2_147_483_646,
      stdout: stream(cmd === "git" ? gitAnswer(args, root, origin) : ""),
      stderr: stream(""),
      exited: blocked ? aEnds : Promise.resolve(0),
      exitCode: blocked ? null : 0,
      signalCode: null,
    };
  });
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const { verifyCard } = await import("../../../src/verify/verify.ts");
  const notices: string[] = [];
  const depsWith = (notice: (line: string) => void, sleep: (ms: number) => Promise<void>) => ({
    clock: {
      now: () => clock.now(),
      timer: (ms: number, fn: () => void) => clock.timer(ms, fn),
      sleep,
    },
    logger: new MemoryLogger(clock),
    env: {},
    store: store.value,
    lockDir: join(home, "locks"),
    notice,
  });
  let first: Promise<unknown> = Promise.resolve();
  let second: Promise<unknown> = Promise.resolve();
  try {
    let firstEnded = false;
    first = verifyCard(
      { card: CardId.parse("A-1"), checkPath: check, cwd: rootA },
      depsWith(
        () => {},
        (ms) => clock.sleep(ms),
      ),
    ).finally(() => {
      firstEnded = true;
    });
    // A holds the gate once its command has started; a first verify that refuses first ends this.
    for (let turns = 0; !log.includes("start A") && !firstEnded && turns < 1_000; turns++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(log).toContain("start A");
    second = verifyCard(
      { card: CardId.parse("B-1"), checkPath: check, cwd: rootB },
      depsWith(
        (line) => notices.push(line),
        async (ms) => {
          // B is polling for the gate: it has not started, and A may now end.
          expect(log).not.toContain("start B");
          finishA();
          await clock.sleep(ms);
        },
      ),
    );
    await Promise.all([first, second]);
  } finally {
    finishA();
    await Promise.allSettled([first, second]);
    store.value.close();
  }
  expect(notices.join("")).toContain("waiting for the gate held by A-1");
  expect(log.indexOf("start B")).toBeGreaterThan(log.indexOf("end A"));
});
