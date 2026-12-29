import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const NOW = 1_000 * 60 * MIN;

/** A new process opens the database file and prints the idle minutes of one alias. */
const READER = `
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
const [path, now] = process.argv.slice(2);
const r = Store.open(path, new FakeClock(Number(now)));
if (!r.ok) process.exit(2);
console.log(r.value.idleMinutes("a", Number(now) - 60 * 60_000, Number(now)));
r.value.close();
`;

test("idle minutes written by one process are read by a new process", async () => {
  const dir = tempDir();
  const path = join(dir, "devd.db");
  const opened = Store.open(path, new FakeClock(NOW));
  if (!opened.ok) throw new Error("store");
  expect(typeof opened.value.addIdleInterval).toBe("function");
  opened.value.addIdleInterval("a", NOW - 5 * MIN, NOW);
  opened.value.close();
  const script = join(dir, "read.ts");
  await Bun.write(script, READER.replaceAll("../../../src", join(process.cwd(), "src")));
  const res = await exec({
    cmd: process.execPath,
    args: [script, path, String(NOW)],
    purpose: "test: read the idle minutes in a new process",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it does not decide the result.
    timeoutMs: 10_000,
    env: childEnv(dir),
  });
  expect([res.timedOut, res.exitCode, res.stderr]).toEqual([false, 0, ""]);
  expect(res.stdout.trim()).toBe("5");
});
