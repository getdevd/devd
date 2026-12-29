import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { childEnv } from "../../helpers/env.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The held command and the second command each have a 15 s run deadline. The second one ends
// first, so the longest chain is 15 s plus the setup, inside the 20 s file budget.
setDefaultTimeout(18_000);
const RUN_MS = 15_000;

const WORKER = join(import.meta.dir, "closeout.worker.ts");

test("two command processes on one database post one closeout comment", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const keyFile = join(home, "linear.key");
  writeFileSync(keyFile, "k\n");
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {
        one: {
          kind: "linear",
          workspace: "personal",
          team: "A",
          api_key_env: "DEVD_TEST_KEY_ONE",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p1: { repo: "/r/example-handle2/one", connection: "one" } },
      linear: { key_file: keyFile },
    }),
  );
  const store = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
  if (!store.ok) throw new Error(store.error.kind);
  store.value.appendEvent("card.landed", { card: "A-1", connection: "one" });

  const dir = tempDir();
  const gate = join(dir, "gate");
  const log = join(dir, "log");
  const start = (g: string, wait: string) =>
    run(
      {
        cmd: process.execPath,
        args: [WORKER, home, g, log, "A-1", "p1", wait],
        purpose: "run one closeout command",
        timeoutMs: RUN_MS,
        env: childEnv(home),
      },
      { clock: realClock, logger: new MemoryLogger(realClock) },
    );
  const first = start(gate, "");
  try {
    // The second command starts its work only once the first one has begun its post.
    const second = await start("-", `${log}.started`);
    if (!second.ok) throw new Error(second.error.kind);
    expect(second.value.exitCode).toBe(0);
    expect(second.value.stdout).toContain("already has a closeout");
    writeFileSync(gate, "1");
    const done = await first;
    if (!done.ok) throw new Error(done.error.kind);
    expect(done.value.exitCode).toBe(0);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["A-1 x"]);
    const kinds = store.value
      .cardEvents("A-1")
      .map((e) => e.kind)
      .filter((k) => k.startsWith("card.closeout"));
    expect(kinds).toEqual(["card.closeout", "card.closeout-posted"]);
  } finally {
    writeFileSync(gate, "1");
    await first;
    store.value.close();
  }
});
