import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HEAD = "a".repeat(40);
const KEYS_TREE = "c".repeat(40);
const EARLY_TREE = "d".repeat(40);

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

let lookups = 0;

/** Git answers: the first tree lookup says EARLY_TREE, every later one says KEYS_TREE. */
function gitAnswer(args: readonly string[], root: string): string {
  switch (args[0]) {
    case "rev-parse":
      if (args.includes("--show-toplevel")) return root;
      if (args.includes("--git-common-dir")) return join(root, ".git");
      if (args.includes("--quiet")) return "";
      if (args.includes("HEAD^{tree}")) return lookups++ === 0 ? EARLY_TREE : KEYS_TREE;
      return HEAD;
    case "merge-base":
      return "b".repeat(40);
    default:
      return "";
  }
}

test("the event names the tree that the keys read, not the first lookup", async () => {
  lookups = 0;
  const root = tempDir("attempt-keys-");
  const home = tempDir("attempt-keys-home-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({ lint: ["stub-lint"], test: ["stub-test"], test_report: ".devd/junit.xml" }),
  );
  const check = join(home, "check.json");
  writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
  Reflect.set(Bun, "spawn", (argv: string[]) => {
    const [cmd = "", ...args] = argv;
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
  const clock = new FakeClock(1_000);
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const { verifyCard } = await import("../../../src/verify/verify.ts");
  expect(verifyCard).toBeDefined();
  try {
    const logger = new MemoryLogger(clock);
    const deps = {
      clock,
      logger,
      env: {},
      store: store.value,
      lockDir: join(home, "locks"),
      notice: () => {},
    };
    const card = CardId.parse("MOX-1");
    const outcome = await verifyCard({ card, checkPath: check, cwd: root }, deps);
    expect(outcome.error?.kind).toBe("tree-changed");
    expect(store.value.eventsOfKind("verify.attempt")[0]?.data.tree).toBe(KEYS_TREE);
    // The event names the stage of the call; the log line does not.
    await verifyCard({ card, cwd: root, stage: "full" }, deps);
    const stages = store.value.eventsOfKind("verify.attempt").map((e) => e.data.stage);
    expect(stages).toEqual(["static", "full"]);
    const lines = logger.lines.filter((r) => r.kind === "verify");
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(Object.keys(line)).not.toContain("stage");
  } finally {
    store.value.close();
  }
});
