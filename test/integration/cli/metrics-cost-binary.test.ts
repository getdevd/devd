import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { gateBinary } from "../../helpers/gate-binary.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The compiled child reads the real clock, so the test sets the turn times instead: the turns
// start one hour before a fixed UTC time of day, and the price row is dated from the turns.
// Each case: 5 s setup + one 10 s compiled CLI child limit = 15 s. Two cases: 30 s. The manifest adds 5 s.
const DAY_MS = 86_400_000;
const CASES: ReadonlyArray<readonly [string, number]> = [
  ["00:10", 600_000],
  ["12:00", 43_200_000],
];
for (const [label, offsetMs] of CASES) {
  test(`compiled devd metrics prices a Claude transcript per wake cause at ${label} UTC`, async () => {
    const home = tempDir("metrics-cost-binary-");
    mkdirSync(join(home, ".devd"));
    const price = { input: 3, cache_read: 0.3, cache_write: 3.75, output: 15 };
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ usage: { prices: { claude: { cm: price } } } }),
    );
    const now = Math.floor(realClock.now() / DAY_MS) * DAY_MS + offsetMs;
    const start = now - 3_600_000;
    const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(now));
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.insertSession({
      session_id: "s-cost",
      name: "tl:p",
      role: "tl",
      card_id: null,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: start,
    });
    opened.value.close();
    // The override row the binary would date at its first load, dated from the turns instead.
    writeFileSync(
      join(home, ".devd", "prices.json"),
      `${JSON.stringify({
        rows: [
          {
            provider: "anthropic",
            model: "cm",
            effective_from: new Date(start).toISOString().slice(0, 10),
            ...price,
            source: "usage.prices config override",
          },
        ],
      })}\n`,
    );
    const db = new Database(join(home, ".devd", "devd.db"));
    const wake = db.query("INSERT INTO tl_wakes (time, session, cause) VALUES (?, 'tl:p', ?)");
    wake.run(start + 1000, "msg");
    wake.run(start + 3000, "tick");
    db.close();
    const projects = join(home, ".claude", "projects", "proj");
    mkdirSync(projects, { recursive: true });
    const entry = (id: string, at: number) =>
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(at).toISOString(),
        message: {
          id,
          model: "cm",
          usage: {
            input_tokens: 1_000_000,
            cache_read_input_tokens: 2_000_000,
            cache_creation_input_tokens: 1_000_000,
            output_tokens: 100_000,
          },
        },
      });
    writeFileSync(
      join(projects, "s-cost.jsonl"),
      [1500, 2000, 3500, 4000].map((t, i) => entry(`m${i}`, start + t)).join("\n"),
    );
    const output = join(home, "metrics-output");
    const result = await exec({
      cmd: "bash",
      args: [
        "-c",
        'binary=$1; output=$2; exec "$binary" metrics --since "$3" > "$output"',
        "metrics",
        gateBinary(process.env),
        output,
        new Date(start - 3_600_000).toISOString(),
      ],
      purpose: "test compiled metrics cost",
      // hygiene-allow real-deadline: a kill limit for a child that exits after reporting; no assertion waits for it.
      timeoutMs: 10_000,
      env: childEnv(home),
    });
    expect(result.exitCode).toBe(0);
    const text = readFileSync(output, "utf8");
    console.log(`binary ${gateBinary(process.env)} home ${home} at ${label} UTC\n${text}`);
    // One turn: 3 + 0.6 + 3.75 + 1.5 = 8.85 USD; two per cause; total 35.4.
    expect(text).toContain("cost cause msg: $17.7000");
    expect(text).toContain("cost cause tick: $17.7000");
    expect(text).toContain("cost total all: $35.4000");
  }, 15_000);
}
