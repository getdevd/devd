/**
 * Two independent starters (two processes with their own connections) that share one stored
 * state each ask for a port range at the same moment; the ranges must not overlap.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { childEnv } from "../../helpers/env.ts";
import { execBounded } from "../../helpers/gate-exec.ts";
import { waitForFile } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Each round starts two processes that wait for one file; a round takes under 2 s and the
// process deadline of the gate bound is not reached. 6 rounds: below 12 s plus setup.
setDefaultTimeout(30_000);

const STORE = join(import.meta.dir, "..", "..", "..", "src", "core", "store.ts");
const CLOCK = join(import.meta.dir, "..", "..", "..", "src", "core", "clock.ts");

/** The starter: waits for the go file, then asks for a range, and prints it. */
const STARTER = `
const [db, card, go] = process.argv.slice(1);
const { Store } = await import(${JSON.stringify(STORE)});
const { FakeClock } = await import(${JSON.stringify(CLOCK)});
const { existsSync } = await import("node:fs");
const opened = Store.open(db, new FakeClock(1000));
if (!opened.ok) throw new Error(opened.error.kind);
await Bun.write(go + ".ready." + card, "");
while (!existsSync(go)) await Bun.sleep(1);
console.log(opened.value.portBaseOf(card, "hq", 1000));
`;

test("two starters that run at the same time never get overlapping ranges", async () => {
  for (let round = 0; round < 6; round++) {
    const dir = tempDir();
    const db = join(dir, "devd.db");
    const run = (card: string, go: string) =>
      execBounded({
        cmd: process.execPath,
        args: ["-e", STARTER, db, card, go],
        env: childEnv(dir),
        cwd: dir,
        purpose: "test: independent starter",
      });
    // One starter runs first, so both later starters find the finished schema.
    const warm = join(dir, "warm");
    writeFileSync(warm, "");
    expect((await run("MOX-0", warm)).exitCode).toBe(0);
    const go = join(dir, "go");
    const pair = [run(`MOX-${round}1`, go), run(`MOX-${round}2`, go)];
    // Release the barrier only when both starters have opened the store.
    const ready = pair.map((_, i) => `${go}.ready.MOX-${round}${i + 1}`);
    for (const f of ready) await waitForFile(f, 10_000);
    writeFileSync(go, "");
    const done = await Promise.all(pair);
    const bases = done.map((r) => Number(r.stdout.trim()));
    for (const r of done) expect(r.exitCode).toBe(0);
    expect(Math.abs((bases[0] ?? 0) - (bases[1] ?? 0))).toBeGreaterThanOrEqual(100);
  }
});
