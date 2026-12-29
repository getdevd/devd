import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
/**
 * Gone sessions: more than one pass reads (3 batches of 100). A tenth of them ended two days
 * ago, one has an old exit and a recent one, one has no exit at all.
 */
const GONE = 350;
/** A read returns 100 sessions at most and a pass makes 3 reads. */
const EXIT_BATCH_ROWS = 100;
const EXIT_BATCHES_PER_PASS = 3;
const PER_PASS = EXIT_BATCH_ROWS * EXIT_BATCHES_PER_PASS;
/** The session that ends the first pass: the PER_PASS-th gone session. */
const LAST_OF_PASS = PER_PASS - 1;

const name = (i: number): string => `g${String(i).padStart(3, "0")}`;
const stale = (i: number): boolean => i % 10 === 9;
/** The session with two exits: the first is old, the last is recent. */
const TWICE = 5;
/** The session with no exit event. */
const NONE = 6;

afterEach(() => {
  mock.restore();
});

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", projects: { p1: { repo: "/r/o/one" } } }),
  );
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  for (let i = 0; i < GONE; i++) {
    const id = name(i);
    store.insertSession({
      session_id: id,
      name: `eng:A-${id}`,
      role: "engineer",
      card_id: `A-${id}`,
      project: "p1",
      machine: "hq",
      runtime: "claude",
      handle: id,
      cwd: "/nonexistent",
      status: "gone",
      started_at: 1,
    });
    if (i === NONE) continue;
    const exit = (ago: number) => {
      clock.advance(NOW - ago - clock.now());
      store.appendEvent("session.exit", { session: id, name: `eng:A-${id}`, reason: null });
    };
    if (i === TWICE) exit(3 * 48 * HOUR);
    exit(stale(i) ? 48 * HOUR : HOUR);
  }
  clock.advance(NOW - clock.now());
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    reviewer: () => {
      throw new Error("never");
    },
    tracker: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
  };
  return { deps, store };
}

const Out = z.object({
  rows: z.array(z.object({ card_id: z.string() })),
  exit_next: z.string(),
  exit_batches: z.number(),
});

async function scanPass(
  deps: CliDeps,
  after: string,
  batches = EXIT_BATCHES_PER_PASS,
  carry: readonly string[] = [],
) {
  let out = "";
  const code = await main(
    [
      "scan",
      "--tl",
      "p1",
      "--json",
      "--exit-after",
      after,
      "--exit-batches",
      String(batches),
      ...(carry.length === 0 ? [] : ["--exit-carry", carry.join(",")]),
    ],
    {
      ...deps,
      out: (t) => {
        out += t;
      },
    },
  );
  expect(code).toBe(0);
  const got = Out.parse(JSON.parse(out));
  return {
    ids: got.rows.map((r) => r.card_id.slice(2)),
    next: got.exit_next,
    used: got.exit_batches,
  };
}

describe("devd scan reads the exit events in bounded batches", () => {
  test("two passes read every eligible session once, each pass within its cap", async () => {
    const { deps, store } = setup();
    expect(typeof Reflect.get(Store.prototype, "latestExitTimes")).toBe("function");
    const reads = spyOn(Store.prototype, "latestExitTimes");
    const perSession = spyOn(Store.prototype, "sessionEvents");
    const first = await scanPass(deps, "");
    // One query for each of the 3 batches of 100 gone sessions, and no more.
    expect(reads).toHaveBeenCalledTimes(EXIT_BATCHES_PER_PASS);
    expect(first.used).toBe(EXIT_BATCHES_PER_PASS);
    expect(first.next).toBe(name(LAST_OF_PASS));
    const second = await scanPass(deps, first.next);
    // The second pass reads the 50 sessions left in one batch and reaches the end.
    expect(reads).toHaveBeenCalledTimes(EXIT_BATCHES_PER_PASS + 1);
    expect(second.used).toBe(1);
    expect(second.next).toBe("");
    store.close();
    expect(perSession).not.toHaveBeenCalled();
    const want = Array.from({ length: GONE }, (_, i) => i)
      .filter((i) => !stale(i) && i !== NONE)
      .map(name);
    // A recent exit wins over an old one (hit); a stale exit and a missing exit are left out (miss).
    expect(first.ids.every((id) => id <= name(LAST_OF_PASS))).toBe(true);
    expect(second.ids.every((id) => id > name(LAST_OF_PASS))).toBe(true);
    expect([...first.ids, ...second.ids].sort()).toEqual(want);
    expect(first.ids).toContain(name(TWICE));
    expect(first.ids).not.toContain(name(NONE));
  });

  test("an allowance of no batch reads no gone session and leaves the cursor where it was", async () => {
    const { deps, store } = setup();
    const got = await scanPass(deps, name(7), 0);
    store.close();
    expect(got.ids).toEqual([]);
    expect(got.used).toBe(0);
    expect(got.next).toBe(name(7));
  });

  test("a scan with no cursor reads every batch", async () => {
    const { deps, store } = setup();
    let out = "";
    const code = await main(["scan", "--tl", "p1", "--json"], {
      ...deps,
      out: (t) => {
        out += t;
      },
    });
    store.close();
    expect(code).toBe(0);
    const got = Out.pick({ rows: true }).strict().parse(JSON.parse(out));
    expect(got.rows).toHaveLength(GONE - GONE / 10 - 1);
  });
});
