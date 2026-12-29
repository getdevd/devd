import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { Transport, TransportError } from "../../../src/remote/transport.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import type { VerifyOutcome } from "../../../src/verify/verify.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("A-1");
const OTHER = CardId.parse("A-2");
const REFUSED = "devd verify: --reset is for the lead, owner, TL and EM; an Engineer asks the TL\n";

let hq: string;
let hosts: Map<string, string>;
let clock: FakeClock;
let calls: string[];
let down: TransportError | null;

function sink(): { out: string[]; err: string[] } {
  return { out: [], err: [] };
}

function homeOf(): string {
  const h = tempDir("verify-reset-remote-");
  mkdirSync(join(h, ".devd"));
  writeFileSync(
    join(h, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5", verify_failure_limit: 3 }),
  );
  return h;
}

beforeEach(() => {
  clock = new FakeClock(10_000_000);
  hq = homeOf();
  hosts = new Map([
    ["example-vm-9", homeOf()],
    ["example-vm-3", homeOf()],
  ]);
  calls = [];
  down = null;
});

function withStore<T>(home: string, f: (s: Store) => T): T {
  const s = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!s.ok) throw new Error(s.error.kind);
  try {
    return f(s.value);
  } finally {
    s.value.close();
  }
}
const hqStore = <T>(f: (s: Store) => T) => withStore(hq, f);
const hostStore = <T>(h: string, f: (s: Store) => T) => withStore(hosts.get(h) ?? "", f);

let n = 0;
function session(
  machine: string,
  status: "running" | "gone",
  role: "engineer" | "tl" | "em" = "engineer",
  card: string | null = CARD,
): string {
  n++;
  const id = `s${n}`;
  hqStore((s) =>
    s.insertSession({
      session_id: id,
      name: `${role}:${id}`,
      role,
      card_id: card,
      project: role === "tl" ? "p" : null,
      machine,
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status,
      started_at: 1_000 + n,
    }),
  );
  return id;
}

function fail(store: Store, card: CardId, times = 3) {
  for (let i = 0; i < times; i++) {
    const a = store.admitVerify(card).admitted;
    if (a === null) throw new Error("refused");
    store.settleVerify(card, a, true);
  }
}

function depsOf(
  home: string,
  env: Record<string, string>,
  stdin: string,
  o: { out: string[]; err: string[] },
): CliDeps {
  const never = (what: string) => () => {
    throw new Error(`never reaches ${what}`);
  };
  return {
    clock,
    env: { HOME: home, ...env },
    cwd: markCheckout(home),
    out: (t) => o.out.push(t),
    err: (t) => o.err.push(t),
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => stdin,
    verifyCard: never("a verifier"),
  };
}

/** Runs `devd worker verify-reset` on a host, as the HQ channel does. */
async function onHost(
  host: string,
  request: object,
  env: Record<string, string> = {},
  underSshd = false,
) {
  const o = sink();
  const code = await main(["worker", "verify-reset"], {
    ...depsOf(hosts.get(host) ?? "", env, JSON.stringify(request), o),
    underSshd: () => underSshd,
  });
  return { code, reply: o.out.join("") };
}

const transport: Transport = {
  async exec(machine, argv, opts) {
    calls.push(machine);
    if (down !== null) return err(down);
    expect(argv).toEqual(["devd", "worker", "verify-reset"]);
    const r = await onHost(
      machine,
      JSON.parse(opts.stdin ?? "{}"),
      {
        SSH_CONNECTION: "hq 1 host 22",
      },
      true,
    );
    return ok({
      pid: 0,
      exitCode: r.code,
      signal: null,
      timedOut: false,
      stdout: r.reply,
      stderr: "",
      truncated: false,
      durationMs: 0,
    });
  },
};

async function reset(env: Record<string, string> = {}, card: string = CARD) {
  const o = sink();
  const deps = { ...depsOf(hq, env, "", o), transport };
  const code = await main(["verify", "--reset", card], deps);
  return { code, out: o.out.join(""), err: o.err.join("") };
}

const budget = (h: string, card: CardId = CARD) => hostStore(h, (s) => s.verifyBudget(card, 3));
const resetEvents = (s: Store) => s.eventsOfKind("verify.reset");

describe("devd verify --reset from HQ", () => {
  test("goes to the newest non-gone session's host only, once", async () => {
    session("example-vm-3", "running");
    session("hq", "gone");
    session("example-vm-9", "running");
    session("hq", "gone");
    hostStore("example-vm-9", (s) => fail(s, CARD));
    const res = await reset();
    expect(calls).toEqual(["example-vm-9"]);
    expect(res.code).toBe(0);
    expect(res.out).toBe(`verify ${CARD}: failed-verify count and block cleared on example-vm-9\n`);
    expect(budget("example-vm-9")).toEqual({ failures: 0, running: 0, blocked: false });
  });

  test("only gone records: the newest record's machine", async () => {
    session("example-vm-3", "gone");
    session("example-vm-9", "gone");
    hostStore("example-vm-9", (s) => fail(s, CARD));
    const res = await reset();
    expect(calls).toEqual(["example-vm-9"]);
    expect(res.out).toContain("cleared on example-vm-9");
  });

  test("no record: HQ, with the existing line", async () => {
    hqStore((s) => fail(s, CARD));
    const res = await reset();
    expect(calls).toEqual([]);
    expect(res.code).toBe(0);
    expect(res.out).toBe(`verify ${CARD}: failed-verify count and block cleared\n`);
    expect(hqStore((s) => s.verifyBudget(CARD, 3)).blocked).toBe(false);
  });

  test("before dispatch: cannot reach, exit 1, no store changes", async () => {
    session("example-vm-9", "running");
    hostStore("example-vm-9", (s) => fail(s, CARD));
    down = { kind: "unreachable", detail: "boom" };
    const res = await reset();
    expect(res.code).toBe(1);
    expect(res.err).toBe(
      `verify ${CARD}: partial reset: could not clear the Engineer host example-vm-9 store (cannot reach it: boom)\n`,
    );
    expect(budget("example-vm-9").failures).toBe(3);
    expect(hostStore("example-vm-9", resetEvents)).toHaveLength(0);
    expect(hqStore(resetEvents)).toHaveLength(0);
  });

  test("after dispatch with no answer: the no-answer line, exit 1", async () => {
    session("example-vm-9", "running");
    down = { kind: "timeout", timeoutMs: 30 * 1000 };
    const res = await reset();
    expect(res.code).toBe(1);
    expect(res.err).toBe(
      `verify ${CARD}: partial reset: could not clear the Engineer host example-vm-9 store (no answer; the reset may have run)\n`,
    );
  });

  test("a second reset of a clear card exits 0 with the host line", async () => {
    session("example-vm-9", "running");
    hostStore("example-vm-9", (s) => fail(s, CARD));
    expect((await reset()).code).toBe(0);
    const again = await reset();
    expect(again.code).toBe(0);
    expect(again.out).toBe(`verify ${CARD}: not blocked; nothing to reset\n`);
  });

  test("after a remote reset: count zero, one event, other card unchanged", async () => {
    session("example-vm-9", "running");
    hostStore("example-vm-9", (s) => {
      fail(s, CARD);
      fail(s, OTHER, 2);
    });
    await reset();
    expect(budget("example-vm-9").failures).toBe(0);
    expect(hostStore("example-vm-9", resetEvents)).toHaveLength(1);
    expect(budget("example-vm-9", OTHER).failures).toBe(2);
  });
});

const REFUSED_ROLES: "engineer"[] = ["engineer"];

describe("who may reset", () => {
  test.each(REFUSED_ROLES)("a %s session is refused on HQ before any call", async (role) => {
    session("example-vm-9", "running");
    const id = session("hq", "running", role, "B-1");
    const res = await reset({ DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: id });
    expect(res.code).toBe(1);
    expect(res.err).toBe(REFUSED);
    expect(calls).toEqual([]);
  });

  test("an unknown session id is refused", async () => {
    const res = await reset({ DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "nope" });
    expect(res.code).toBe(1);
    expect(res.err).toBe(REFUSED);
  });

  test("the EM session is sent through and the reset runs on the host", async () => {
    session("example-vm-9", "running");
    hostStore("example-vm-9", (s) => fail(s, CARD));
    const em = session("hq", "running", "em", null);
    const res = await reset({ DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: em });
    expect(res.code).toBe(0);
    expect(calls).toEqual(["example-vm-9"]);
    expect(budget("example-vm-9").failures).toBe(0);
  });

  test("a direct call on the host without a session id is refused", async () => {
    hostStore("example-vm-9", (s) => fail(s, CARD));
    const direct = await onHost("example-vm-9", { card: CARD });
    expect(direct.reply).toContain("failed");
    const forged = await onHost("example-vm-9", { card: CARD }, { SSH_CONNECTION: "hq 1 host 22" });
    expect(forged.reply).toContain("failed");
    expect(budget("example-vm-9").failures).toBe(3);
    expect(hostStore("example-vm-9", resetEvents)).toHaveLength(0);
  });

  test("a call that is not from HQ's channel is refused and changes nothing", async () => {
    const em = session("hq", "running", "em", null);
    hostStore("example-vm-9", (s) => fail(s, CARD));
    const ssh = { SSH_CONNECTION: "hq 1 host 22" };
    const named = await onHost(
      "example-vm-9",
      { card: CARD },
      { ...ssh, DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: em },
      true,
    );
    expect(named.reply).toContain("failed");
    const claimed = await onHost(
      "example-vm-9",
      { card: CARD, session_id: em, role: "em" },
      ssh,
      true,
    );
    expect(claimed.reply).toContain("failed");
    expect(budget("example-vm-9").failures).toBe(3);
    expect(hostStore("example-vm-9", resetEvents)).toHaveLength(0);
  });
});

describe("the host's reset is one transaction", () => {
  test("a failure after the budget reset leaves the count and the events as they were", async () => {
    session("example-vm-9", "running");
    hostStore("example-vm-9", (s) => fail(s, CARD));
    const path = join(hosts.get("example-vm-9") ?? "", ".devd", "devd.db");
    const db = new Database(path);
    db.run(
      `CREATE TRIGGER no_reset BEFORE INSERT ON events WHEN NEW.kind = 'verify.reset'
       BEGIN SELECT RAISE(ABORT, 'injected'); END`,
    );
    db.close();
    let threw = false;
    try {
      await onHost("example-vm-9", { card: CARD }, {}, true);
    } catch {
      threw = true;
    }
    expect(threw || budget("example-vm-9").failures === 3).toBe(true);
    expect(budget("example-vm-9")).toEqual({ failures: 3, running: 0, blocked: true });
    expect(hostStore("example-vm-9", resetEvents)).toHaveLength(0);
  });
});

/** A real `devd verify` start on a host's store, with a verifier that passes. */
async function startOnHost(host: string, check: string) {
  const o = sink();
  const calls: string[] = [];
  const deps: CliDeps = {
    ...depsOf(hosts.get(host) ?? "", {}, "", o),
    verifyCard: async (input): Promise<VerifyOutcome> => {
      calls.push(input.card);
      return { result: null, error: null };
    },
  };
  const code = await main(["verify", "--card", CARD, "--check", check], deps);
  return { code, err: o.err.join(""), calls };
}

describe("local stack", () => {
  test("a capped host admits a verify start after the reset from HQ", async () => {
    session("example-vm-9", "running");
    const check = join(hq, "check.json");
    writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
    hostStore("example-vm-9", (s) => fail(s, CARD));
    const capped = await startOnHost("example-vm-9", check);
    expect(capped.code).toBe(1);
    expect(capped.err).toContain("blocked after 3 failed verifies");
    expect(capped.calls).toEqual([]);
    expect((await reset()).code).toBe(0);
    expect(budget("example-vm-9")).toEqual({ failures: 0, running: 0, blocked: false });
    const started = await startOnHost("example-vm-9", check);
    expect(started.code).toBe(0);
    expect(started.calls).toEqual([CARD]);
    expect(hqStore(resetEvents)).toHaveLength(0);
  });
});

test("remote reset uses the worker local limit and preserves the HQ count", async () => {
  session("example-vm-9", "running");
  const workerHome = hosts.get("example-vm-9");
  if (workerHome === undefined) throw new Error("worker missing");
  writeFileSync(
    join(workerHome, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      verify_failure_limit: 2,
    }),
  );
  hqStore((s) => fail(s, CARD, 2));
  hostStore("example-vm-9", (s) => fail(s, CARD, 2));
  const result = await reset();
  expect(result.code).toBe(0);
  expect(hqStore((s) => s.verifyBudget(CARD, 3).failures)).toBe(2);
  expect(hostStore("example-vm-9", (s) => s.verifyBudget(CARD, 2).failures)).toBe(0);
});
