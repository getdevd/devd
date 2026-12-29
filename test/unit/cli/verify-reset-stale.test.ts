import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const CARD = CardId.parse("A-1");

let home: string;
let clock: FakeClock;

beforeEach(() => {
  home = tempDir("verify-reset-stale-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ verify_failure_limit: 3 }));
  clock = new FakeClock(10_000_000);
});

function withStore<T>(f: (s: Store) => T): T {
  const s = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!s.ok) throw new Error(s.error.kind);
  try {
    return f(s.value);
  } finally {
    s.value.close();
  }
}

/** Admits a verify that started `ago` ms before the clock, then returns the clock to now. */
function running(ago: number) {
  clock.advance(-ago);
  const id = withStore((s) => s.admitVerify(CARD, process.pid, 3, () => false).admitted);
  clock.advance(ago);
  return id;
}

const failed = (times = 2, card = CARD) =>
  withStore((s) => {
    for (let i = 0; i < times; i++) {
      const a = s.admitVerify(card, process.pid, 3).admitted;
      if (a === null) throw new Error("refused");
      s.settleVerify(card, a, true);
    }
  });

async function reset(card = "A-1") {
  let out = "";
  const never = (what: string) => () => {
    throw new Error(`devd verify --reset never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    verifyCard: never("a verifier"),
  };
  const code = await main(["verify", "--reset", card], deps);
  return { code, out };
}

const budget = () => withStore((s) => s.verifyBudget(CARD, 3));
const events = (kind: string) => withStore((s) => s.eventsOfKind(kind));

describe("devd verify --reset and stale running rows", () => {
  test("a stale running row ends as failed and the cap allows a verify", async () => {
    failed();
    const stale = running(20 * MIN);
    expect(withStore((s) => s.admitVerify(CARD, process.pid, 3).admitted)).toBeNull();
    const res = await reset();
    expect(res.code).toBe(0);
    const ended = events("verify.failed").filter((e) => JSON.stringify(e).includes('"reason"'));
    expect(ended).toHaveLength(1);
    expect(JSON.stringify(ended[0])).toContain("expired by reset");
    expect(JSON.stringify(ended[0])).toContain(`"admitted":${stale}`);
    expect(events("verify.admitted")).toHaveLength(3);
    expect(budget()).toEqual({ failures: 0, running: 0, blocked: false });
    expect(withStore((s) => s.admitVerify(CARD, process.pid, 3).admitted)).not.toBeNull();
  });

  test("a live running row stays running and the reset says so", async () => {
    failed();
    running(5 * MIN);
    const res = await reset();
    expect(res.out).toContain("kept 1 running row");
    expect(budget().running).toBe(1);
    expect(
      events("verify.failed").filter((e) => JSON.stringify(e).includes('"reason"')),
    ).toHaveLength(0);
  });

  test("a stale and a live row: only the live one counts", async () => {
    failed(1);
    const stale = running(20 * MIN);
    const live = running(5 * MIN);
    expect(stale).not.toBeNull();
    expect(live).not.toBeNull();
    await reset();
    expect(budget()).toEqual({ failures: 0, running: 1, blocked: false });
    const ended = events("verify.failed")
      .map((e) => JSON.stringify(e))
      .filter((e) => e.includes('"reason"'));
    expect(ended).toHaveLength(1);
    expect(ended[0]).toContain(`"admitted":${stale}`);
    expect(ended[0]).not.toContain(`"admitted":${live}`);
    expect(events("verify.released")).toHaveLength(0);
  });

  test("a card with no verify rows resets and changes nothing else", async () => {
    const res = await reset();
    expect(res.code).toBe(0);
    expect(events("verify.failed")).toHaveLength(0);
    expect(budget()).toEqual({ failures: 0, running: 0, blocked: false });
  });
});
