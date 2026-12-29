import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { gateBinary } from "../../helpers/gate-binary.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Worst chain: 2 s setup + one reset call (8 s deadline) + 10 s cleanup = 20 s, inside the 25 s budget.
const RESET_MS = 8_000;
const CARD = CardId.parse("A-1");

test("the built devd ends a stale running verify and the cap then allows a verify", async () => {
  const home = tempDir("verify-reset-binary-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ verify_failure_limit: 3 }));
  const dbPath = join(home, ".devd", "devd.db");
  const open = (clock: FakeClock) => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };
  const old = new FakeClock(realClock.now() - 20 * 60_000);
  const seed = open(old);
  for (let i = 0; i < 2; i++) {
    const a = seed.admitVerify(CARD, process.pid, 3).admitted;
    if (a === null) throw new Error("refused");
    seed.settleVerify(CARD, a, true);
  }
  const stale = seed.admitVerify(CARD, process.pid, 3).admitted;
  expect(stale).not.toBeNull();
  expect(seed.admitVerify(CARD, process.pid, 3).admitted).toBeNull();
  seed.close();

  const res = await exec({
    cmd: gateBinary(process.env),
    args: ["verify", "--reset", "A-1"],
    purpose: "test: reset the verify budget with the built binary",
    timeoutMs: RESET_MS,
    env: childEnv(home),
  });
  expect(res.exitCode).toBe(0);

  const check = open(new FakeClock(realClock.now()));
  try {
    const ended = check
      .eventsOfKind("verify.failed")
      .map((e) => JSON.stringify(e))
      .filter((e) => e.includes(`"admitted":${stale}`));
    expect(ended).toHaveLength(1);
    expect(ended[0]).toContain("expired by reset");
    expect(check.verifyBudget(CARD)).toEqual({ failures: 0, running: 0, blocked: false });
    expect(check.admitVerify(CARD).admitted).not.toBeNull();
  } finally {
    check.close();
  }
});
