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

// One case: 5 s setup + one 10 s compiled CLI child limit = 15 s; the test timeout is 15 s.
// The window starts at --since and ends at the next UTC week, so no turn lies after it.
test("compiled devd metrics counts the in-window turns of a running em and tl session", async () => {
  const home = tempDir("metrics-coordination-window-");
  mkdirSync(join(home, ".devd"));
  const price = { input: 3, cache_read: 0.3, cache_write: 3.75, output: 15 };
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ usage: { prices: { claude: { cm: price } } } }),
  );
  const now = realClock.now();
  const start = now - 3_600_000;
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(now));
  if (!opened.ok) throw new Error(opened.error.kind);
  const roles: Array<"em" | "tl"> = ["em", "tl"];
  for (const role of roles) {
    opened.value.insertSession({
      session_id: `s-${role}`,
      name: role === "em" ? "em" : "tl:devd",
      role,
      card_id: null,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: start - 7 * 86_400_000,
    });
  }
  opened.value.close();
  writeFileSync(
    join(home, ".devd", "prices.json"),
    `${JSON.stringify({
      rows: [
        {
          provider: "anthropic",
          model: "cm",
          effective_from: "2000-01-01",
          ...price,
          source: "usage.prices config override",
        },
      ],
    })}\n`,
  );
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
          input_tokens: 0,
          cache_read_input_tokens: 1000,
          cache_creation_input_tokens: 0,
          output_tokens: 100,
        },
      },
    });
  // Turns at offsets from the window start: 3 before, then inside (5 for the EM, 3 for the TL),
  const before = [-3000, -2000, -1000];
  const inside = { em: [1000, 2000, 3000, 4000, 5000], tl: [1000, 2000, 3000] };
  for (const role of roles)
    writeFileSync(
      join(projects, `s-${role}.jsonl`),
      [...before, ...inside[role]].map((t, i) => entry(`${role}${i}`, start + t)).join("\n"),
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
      new Date(start).toISOString(),
    ],
    purpose: "test compiled metrics coordination window",
    // hygiene-allow real-deadline: a kill limit for a child that exits after reporting; no assertion waits for it.
    timeoutMs: 10_000,
    env: childEnv(home),
  });
  expect(result.exitCode).toBe(0);
  const text = readFileSync(output, "utf8");
  console.log(`home ${home}\n${text}`);
  // 8 in-window turns of 1100 tokens. One turn costs 0.0003 + 0.0015 = 0.0018 USD.
  expect(text).toContain("coordination: 8800 tokens");
  expect(text).toContain("cost role em: $0.0090  5 turns");
  expect(text).toContain("cost role tl: $0.0054  3 turns");
}, 15_000);
