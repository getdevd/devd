import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { CHILD_START_HEADROOM_MS } from "../../helpers/budget.ts";
import { buildHostBinary, exec } from "../../helpers/cli.ts";
import { pinnedHq } from "../../helpers/disk-guard.ts";
import { childEnv, wallSeconds, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

// buildHostBinary only reads the path of the gate's binary: no compile runs here. The longest
// test makes two child calls of CHILD_MS (2 x 10 s = 20 s); the file makes three (30 s), plus
// 5 s of setup: 35 s, below the 45 s manifest budget.
setDefaultTimeout(25_000);
beforeAll(async () => {
  await buildHostBinary();
}, 5_000);

const CHILD_MS = CHILD_START_HEADROOM_MS;
const MIN = 60_000;

/** A scratch home: a price table (USD per million input tokens), a config and a store of two running cards. */
function scratchHome(cardUsd: number | null) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const row = (model: string, input: number) =>
    JSON.stringify({
      provider: "anthropic",
      model,
      effective_from: "2026-01-01",
      input,
      cache_write: 0,
      cache_read: 0,
      output: 0,
      source: "test",
    });
  writeFileSync(join(home, ".devd", "prices.json"), `{"rows":[\n${row("m-hi", 10)}\n]}\n`);
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "m-hi",
      // The rows are an hour old: the no-progress rule must not stop them before the cap rule.
      watchdog: { minutes: 0, idle_minutes: 0 },
      // The cards hold 0.3 and 0.8 million tokens in one turn; this test measures the spend cap.
      engineer: { max_context_tokens: 0 },
      ...(cardUsd === null ? {} : { spend: { card_usd: cardUsd } }),
      machines: { hq: pinnedHq(2) },
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "NO_SUCH_KEY",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: home, connection: "c" } },
    }),
  );
  // This host's user service manager may not answer: a stub reports every unit as ended.
  mkdirSync(join(home, "bin"));
  writeFileSync(join(home, "bin", "systemctl"), "#!/bin/sh\necho inactive\nexit 3\n");
  chmodSync(join(home, "bin", "systemctl"), 0o755);
  const now = wallSeconds() * 1000;
  const path = join(home, ".devd", "devd.db");
  const opened = Store.open(path, new FakeClock(now));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  // C-1 costs 3 USD and C-2 costs 8 USD; the rows are 1 minute old, so they are in today's UTC
  // day unless the test runs in the first minute of a day.
  for (const [i, [card, millions]] of [
    ["C-1", 0.3],
    ["C-2", 0.8],
  ].entries()) {
    const id = `00000000-0000-4000-8000-00000000000${i + 1}`;
    store.insertSession(
      {
        session_id: id,
        name: `eng:${card}`,
        role: "engineer",
        card_id: String(card),
        project: "p",
        machine: "hq",
        runtime: "claude",
        handle: id,
        cwd: home,
        status: "running",
        started_at: now - 60 * MIN,
      },
      { at: now - 60 * MIN },
    );
    store.recordSegmentMessages(id, [
      {
        id: `m${i}`,
        model: "m-hi",
        tool: "claude",
        cli_version: "1",
        at: now - MIN,
        usage: {
          input_tokens: Number(millions) * 1_000_000,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 0,
        },
      },
    ]);
  }
  store.close();
  return { home, path, now };
}

async function devd(home: string, args: string[]) {
  return exec({
    cmd: await buildHostBinary(),
    args,
    purpose: "test: devd as a process on a scratch home",
    cwd: home,
    env: childEnv(home, { PATH: withPath(join(home, "bin")) }),
    stdin: "",
    timeoutMs: CHILD_MS,
  });
}

describe("devd spend and the card cap through the real binary", () => {
  test("devd spend prints the lines highest first and the total", async () => {
    const { home } = scratchHome(null);
    const res = await devd(home, ["spend", "--since", "2026-01-01"]);
    expect(res.exitCode).toBe(0);
    expect(res.stdout.split("\n").filter((l) => l !== "")).toEqual([
      expect.stringMatching(/^C-2 {2}engineer {2}m-hi {2}\$8\.00 {2}1\.0 h since progress$/),
      expect.stringMatching(/^C-1 {2}engineer {2}m-hi {2}\$3\.00 {2}1\.0 h since progress$/),
      "total  $11.00",
    ]);
  });

  test("a tick with spend.card_usd below one card stores one stop, one TL message and one owner request", async () => {
    const { home, path } = scratchHome(5);
    // The tracker key is unset, so the tick reports a tracker error; the cap rule does not read it.
    for (const pass of [1, 2]) {
      const res = await devd(home, ["tick"]);
      expect(res.exitCode, `tick ${pass}: ${res.stderr}`).not.toBe(2);
    }
    const opened = Store.open(path, new FakeClock(wallSeconds() * 1000));
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    try {
      expect(store.eventsOfKind("tick.spend-stopped").map((e) => e.data.card)).toEqual(["C-2"]);
      // The stub unit had ended, so the session is gone with no exit reason; the second tick
      // must not resume it.
      expect(store.getSession("00000000-0000-4000-8000-000000000002")?.status).toBe("gone");
      expect(store.eventsOfKind("session.resume")).toEqual([]);
      const tl = store.messagesOf(["tl:p"]).filter((m) => m.text.includes("card spend cap"));
      expect(tl).toHaveLength(1);
      const owner = store.openOwnerMessages();
      expect(owner).toHaveLength(1);
      expect(owner[0]).toMatchObject({ card_id: "C-2" });
    } finally {
      store.close();
    }
  });
});
