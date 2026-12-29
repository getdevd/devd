import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { EXIT_HQ_AHEAD_BEFORE_RUN, type HqAhead, newHqAhead } from "../../../src/cli/hq-ahead.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { LATEST_SCHEMA_VERSION, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { ExecOptions, Transport } from "../../../src/remote/transport.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import type { VerifyError, VerifyOutcome } from "../../../src/verify/verify.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { HQ_SSH, HqWorld, isCardRefresh, SESSION_ENV } from "../../helpers/hq-world.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

const REFUSAL = `devd-remote-started\ndevd: refused: HQ speaks protocol 2 schema ${LATEST_SCHEMA_VERSION + 1}; this caller sent protocol 2 schema ${LATEST_SCHEMA_VERSION}; update devd on the older machine\n`;

const isPing = (argv: readonly string[]) => argv.includes("hq-store") && argv.includes("ping");
const isUnread = (argv: readonly string[]) => argv.includes("unreadTlTells");

/** HQ that turns newer at the first call `turns` matches: from then on it refuses every call. */
class TurningHq implements Transport {
  readonly calls: (readonly string[])[] = [];
  turned = false;
  readonly world: HqWorld;
  readonly turns: (argv: readonly string[]) => boolean;
  constructor(world: HqWorld, turns: (argv: readonly string[]) => boolean) {
    this.world = world;
    this.turns = turns;
  }
  async exec(machine: string, argv: readonly string[], opts: ExecOptions) {
    this.calls.push(argv);
    if (this.turns(argv)) this.turned = true;
    if (this.turned) return ran(8, "", REFUSAL);
    return this.world.exec(machine, argv, opts);
  }
}

let home: string;
let check: string;
let checks: number;

beforeEach(() => {
  checks = 0;
  home = tempDir("hq-ahead-router-");
  mkdirSync(join(home, ".devd"));
  check = join(home, "check.json");
  writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      verify_failure_limit: 3,
      hq: HQ_SSH,
      connections: {
        one: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "DEVD_TEST_KEY",
          states: { ready: "Queued", in_progress: "Doing", in_review: "Checking", done: "Done" },
        },
      },
      projects: {
        p: { repo: "/r/o/one", connection: "one" },
        devd: { repo: "/r/o/one", connection: "one" },
      },
    }),
  );
});

function withStore<T>(f: (s: Store) => T): T {
  const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_000));
  if (!s.ok) throw new Error(s.error.kind);
  try {
    return f(s.value);
  } finally {
    s.value.close();
  }
}

function world(): HqWorld {
  const w = new HqWorld(new FakeClock(1_000));
  w.store((s) =>
    s.setSessionSecretHash(SESSION_ENV.DEVD_SESSION_ID, hashSessionSecret("test-secret")),
  );
  withStore((s) =>
    s.insertSession({
      session_id: SESSION_ENV.DEVD_SESSION_ID,
      name: "eng:MOX-1",
      role: "engineer",
      card_id: "MOX-1",
      project: "devd",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    }),
  );
  return w;
}

/** `devd verify` on the worker, with the state box and a fake verify that counts its runs. */
async function verify(transport: Transport, box: HqAhead, during?: () => VerifyError | null) {
  return run(["verify", "--card", "A-1", "--check", check], transport, box, during);
}

/** `devd <argv>` on the worker in a session, with the state box. */
async function run(
  argv: readonly string[],
  transport: Transport,
  box: HqAhead,
  during?: () => VerifyError | null,
) {
  let err = "";
  const fake = new FakeTracker([{ id: "doing", name: "Doing" }]);
  fake.put("A-1", "Doing", "one", "", { rank: 1 });
  const never = (what: string) => () => {
    throw new Error(`devd verify never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, DEVD_TEST_KEY: "k", ...SESSION_ENV },
    cwd: markCheckout(home),
    out: () => {},
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: fakeFactory({ one: fake }).factory,
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    transport,
    hqAhead: box,
    verifyCard: async (): Promise<VerifyOutcome> => {
      checks++;
      return { result: null, error: during?.() ?? null };
    },
  };
  const code = await main(argv, deps);
  return { code, err };
}

const budget = () => withStore((s) => s.verifyBudget(CardId.parse("w_A-1")));

describe("a session command that meets a newer HQ before it runs", () => {
  test("a refused ping stops the command: no other call, no admission, no check", async () => {
    const hq = new TurningHq(world(), () => true);
    const box = newHqAhead();
    const res = await verify(hq, box);
    expect(res.code).toBe(EXIT_HQ_AHEAD_BEFORE_RUN);
    expect(hq.calls).toHaveLength(1);
    expect(isPing(hq.calls[0] ?? [])).toBe(true);
    expect(checks).toBe(0);
    expect(budget()).toMatchObject({ failures: 0, running: 0 });
  });

  test("a refused card refresh stops the command before it runs", async () => {
    const hq = new TurningHq(world(), isCardRefresh);
    const res = await verify(hq, newHqAhead());
    expect(res.code).toBe(EXIT_HQ_AHEAD_BEFORE_RUN);
    expect(isCardRefresh(hq.calls.at(-1) ?? [])).toBe(true);
    expect(hq.calls.some(isUnread)).toBe(false);
    expect(checks).toBe(0);
    expect(budget()).toMatchObject({ failures: 0, running: 0 });
  });

  test("a refused unread-tell read stops verify before it is admitted", async () => {
    const hq = new TurningHq(world(), isUnread);
    const res = await verify(hq, newHqAhead());
    expect(hq.calls.some(isUnread)).toBe(true);
    expect(res.code).toBe(EXIT_HQ_AHEAD_BEFORE_RUN);
    expect(isUnread(hq.calls.at(-1) ?? [])).toBe(true);
    expect(checks).toBe(0);
    expect(budget()).toMatchObject({ failures: 0, running: 0 });
  });
});

describe("a verify that meets a newer HQ during its run", () => {
  const failing: VerifyError = { kind: "tests-failed", detail: "1 failed", output: "" };

  test("its failure is not counted", async () => {
    const hq = new TurningHq(world(), () => false);
    const box = newHqAhead();
    const res = await verify(hq, box, () => {
      hq.turned = true;
      box.ahead = { protocol: 2, schema: LATEST_SCHEMA_VERSION + 1, reply: ran(8).value };
      return failing;
    });
    expect(checks).toBe(1);
    expect(res.code).not.toBe(0);
    expect(budget()).toMatchObject({ failures: 0, running: 0 });
  });

  test("control: the same failure with HQ unchanged is counted", async () => {
    const hq = new TurningHq(world(), () => false);
    await verify(hq, newHqAhead(), () => failing);
    expect(checks).toBe(1);
    expect(budget()).toMatchObject({ failures: 1, running: 0 });
  });
});

describe("a hook that meets a newer HQ", () => {
  test("keeps each refusal as HQ sent it: nothing is noted, and every call reaches HQ", async () => {
    const hq = new TurningHq(world(), () => true);
    const box = newHqAhead();
    await run(["hook", "Stop"], hq, box);
    await run(["hook", "Stop"], hq, box);
    expect(hq.calls.length).toBeGreaterThanOrEqual(2);
    expect(box.ahead).toBeNull();
    expect(box.events).toEqual([]);
  });
});
