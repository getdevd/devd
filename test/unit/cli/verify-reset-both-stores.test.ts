import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, spyOn, test } from "bun:test";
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
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("w_A-1");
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
  project: string | null = role === "tl" ? "p" : null,
): string {
  n++;
  const id = `s${n}`;
  hqStore((s) =>
    s.insertSession({
      session_id: id,
      name: `${role}:${id}`,
      role,
      card_id: card,
      project,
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
    cwd: home,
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

const resetEvents = (s: Store) => s.eventsOfKind("verify.reset");
const count = (h: string) => (h === "hq" ? hqStore : (f: (s: Store) => number) => hostStore(h, f));
const failures = (h: string) => count(h)((s) => s.verifyBudget(CARD).failures);

describe("devd verify --reset clears both stores", () => {
  test("failures in the HQ store only: both stores end at 0 and the next verify is not blocked", async () => {
    session("example-vm-9", "running");
    hqStore((s) => fail(s, CARD));
    const res = await reset();
    expect(res.code).toBe(0);
    expect(failures("hq")).toBe(0);
    expect(failures("example-vm-9")).toBe(0);
    expect(hqStore((s) => s.admitVerify(CARD).admitted)).not.toBeNull();
  });

  test("failures in the Engineer-host store only", async () => {
    session("example-vm-9", "running");
    hostStore("example-vm-9", (s) => fail(s, CARD));
    expect((await reset()).code).toBe(0);
    expect(failures("hq")).toBe(0);
    expect(failures("example-vm-9")).toBe(0);
  });

  test("failures in both stores", async () => {
    session("example-vm-9", "running");
    hqStore((s) => fail(s, CARD));
    hostStore("example-vm-9", (s) => fail(s, CARD));
    expect((await reset()).code).toBe(0);
    expect(failures("hq")).toBe(0);
    expect(failures("example-vm-9")).toBe(0);
  });

  test("no failures anywhere: nothing to reset, and both stores were queried", async () => {
    session("example-vm-9", "running");
    const queried = spyOn(Store.prototype, "verifyResettable");
    try {
      const res = await reset();
      expect(res.code).toBe(0);
      expect(res.out).toBe(`verify ${CARD}: not blocked; nothing to reset\n`);
      expect(queried).toHaveBeenCalledTimes(2);
      expect(calls).toEqual(["example-vm-9"]);
    } finally {
      queried.mockRestore();
    }
    expect(hqStore(resetEvents)).toHaveLength(0);
    expect(hostStore("example-vm-9", resetEvents)).toHaveLength(0);
  });

  test("a reset run directly on an Engineer host is rejected and changes nothing", async () => {
    hqStore((s) => fail(s, CARD));
    hostStore("example-vm-9", (s) => fail(s, CARD));
    const id = "host-eng";
    hostStore("example-vm-9", (s) =>
      s.insertSession({
        session_id: id,
        name: "engineer:host-eng",
        role: "engineer",
        card_id: CARD,
        project: null,
        machine: "example-vm-9",
        runtime: "claude",
        handle: "h",
        cwd: "/w",
        status: "running",
        started_at: 1_000,
      }),
    );
    const o = sink();
    const deps = depsOf(
      hosts.get("example-vm-9") ?? "",
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: id },
      "",
      o,
    );
    const code = await main(["verify", "--reset", CARD], { ...deps, transport });
    expect(code).toBe(1);
    expect(o.err.join("")).toBe(REFUSED);
    expect(calls).toEqual([]);
    expect(failures("hq")).toBe(3);
    expect(failures("example-vm-9")).toBe(3);
  });

  test("Engineer host unreachable: HQ cleared, exit 1, error names the host", async () => {
    session("example-vm-9", "running");
    hqStore((s) => fail(s, CARD));
    down = { kind: "unreachable", detail: "boom" };
    const res = await reset();
    expect(res.code).toBe(1);
    expect(res.err).toContain("partial reset");
    expect(res.err).toContain("Engineer host example-vm-9");
    expect(failures("hq")).toBe(0);
  });

  test("clearing HQ fails: the host is still cleared, exit 1, error names the HQ store", async () => {
    session("example-vm-9", "running");
    hqStore((s) => fail(s, CARD));
    hostStore("example-vm-9", (s) => fail(s, CARD));
    const db = new Database(join(hq, ".devd", "devd.db"));
    db.run(
      `CREATE TRIGGER no_reset BEFORE INSERT ON events WHEN NEW.kind = 'verify.reset'
       BEGIN SELECT RAISE(ABORT, 'injected'); END`,
    );
    db.close();
    const res = await reset();
    expect(res.code).toBe(1);
    expect(res.err).toContain("partial reset");
    expect(res.err).toContain("the HQ store");
    expect(failures("example-vm-9")).toBe(0);
  });

  test("host reachable but its clear fails: HQ cleared, exit 1, error names the host", async () => {
    session("example-vm-9", "running");
    hqStore((s) => fail(s, CARD));
    hostStore("example-vm-9", (s) => fail(s, CARD));
    const db = new Database(join(hosts.get("example-vm-9") ?? "", ".devd", "devd.db"));
    db.run(
      `CREATE TRIGGER no_reset BEFORE INSERT ON events WHEN NEW.kind = 'verify.reset'
       BEGIN SELECT RAISE(ABORT, 'injected'); END`,
    );
    db.close();
    const res = await reset();
    expect(res.code).toBe(1);
    expect(res.err).toContain("partial reset");
    expect(res.err).toContain("Engineer host example-vm-9");
    expect(failures("hq")).toBe(0);
    expect(failures("example-vm-9")).toBe(3);
  });
});

test("cross-project reset selects the card host, and a mismatch changes nothing", async () => {
  writeFileSync(
    join(hq, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      verify_failure_limit: 3,
      projects: { p: { repo: "/p" }, q: { repo: "/q" } },
    }),
  );
  const tl = session("hq", "running", "tl", null, "p");
  session("example-vm-9", "running", "engineer", CARD, "q");
  hqStore((s) => fail(s, CARD));
  hostStore("example-vm-9", (s) => fail(s, CARD));
  const env = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: tl };
  const result = await reset(env);
  expect(result.code).toBe(0);
  expect(calls).toEqual(["example-vm-9"]);
  expect(failures("hq")).toBe(0);
  expect(failures("example-vm-9")).toBe(0);

  hqStore((s) => fail(s, CARD));
  hostStore("example-vm-9", (s) => fail(s, CARD));
  calls.length = 0;
  const o = sink();
  const code = await main(["verify", "--reset", CARD, "--project", "p"], {
    ...depsOf(hq, env, "", o),
    transport,
  });
  expect(code).toBe(2);
  expect(o.err.join("")).toContain("belongs to q");
  expect(calls).toEqual([]);
  expect(failures("hq")).toBe(3);
  expect(failures("example-vm-9")).toBe(3);
});

test("ambiguous or unmatched card projects cannot clear either store", async () => {
  writeFileSync(
    join(hq, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      verify_failure_limit: 3,
      projects: { p: { repo: "/p" }, q: { repo: "/q" }, x: { repo: "/x" } },
    }),
  );
  const tl = session("hq", "running", "tl", null, "x");
  session("example-vm-9", "running", "engineer", CARD, "p");
  session("example-vm-3", "gone", "engineer", CARD, "q");
  hqStore((s) => fail(s, CARD));
  hostStore("example-vm-9", (s) => fail(s, CARD));
  const result = await reset({ DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: tl });
  expect(result.code).toBe(2);
  expect(result.err).toContain("p, q");
  expect(calls).toEqual([]);
  expect(failures("hq")).toBe(3);
  expect(failures("example-vm-9")).toBe(3);
});

test("a null-project legacy row still determines the newest live host", async () => {
  writeFileSync(
    join(hq, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      verify_failure_limit: 3,
      projects: { p: { repo: "/p" } },
    }),
  );
  session("example-vm-3", "gone", "engineer", CARD, "p");
  session("example-vm-9", "running", "engineer", CARD, null);
  hqStore((s) => fail(s, CARD));
  hostStore("example-vm-9", (s) => fail(s, CARD));
  expect((await reset()).code).toBe(0);
  expect(calls).toEqual(["example-vm-9"]);
  expect(failures("example-vm-9")).toBe(0);
});

test("detached reset authenticates the session and never falls back to owner", async () => {
  writeFileSync(
    join(hq, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      verify_failure_limit: 3,
      projects: { p: { repo: "/p" } },
    }),
  );
  const tl = session("hq", "running", "tl", null, "p");
  hqStore((s) => {
    s.setSessionSecretHash(tl, hashSessionSecret("valid-secret"));
    fail(s, CARD);
  });
  session("example-vm-9", "running", "engineer", CARD, "p");
  const noSecret = await reset({ DEVD_HANDOFF_SESSION_ID: tl });
  expect(noSecret.code).toBe(1);
  expect(failures("hq")).toBe(3);
  expect(calls).toEqual([]);
  const wrongSecret = await reset({ DEVD_HANDOFF_SESSION_ID: tl, DEVD_SESSION_SECRET: "wrong" });
  expect(wrongSecret.code).toBe(1);
  expect(failures("hq")).toBe(3);
  const good = await reset({ DEVD_HANDOFF_SESSION_ID: tl, DEVD_SESSION_SECRET: "valid-secret" });
  expect(good.code).toBe(0);
  expect(failures("hq")).toBe(0);
  expect(calls).toEqual(["example-vm-9"]);
  hqStore((s) => {
    s.recordSessionExit(tl, null);
    fail(s, CARD);
  });
  calls.length = 0;
  const stale = await reset({ DEVD_HANDOFF_SESSION_ID: tl, DEVD_SESSION_SECRET: "valid-secret" });
  expect(stale.code).toBe(1);
  expect(failures("hq")).toBe(3);
  expect(calls).toEqual([]);
});

test("cross-project reset audits through the card project's connection", async () => {
  const connection = {
    kind: "linear",
    workspace: "w",
    team: "A",
    api_key_env: "TEST_KEY",
    states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
  };
  writeFileSync(
    join(hq, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      verify_failure_limit: 3,
      connections: { one: connection, two: connection },
      projects: { p: { repo: "/p", connection: "one" }, q: { repo: "/q", connection: "two" } },
    }),
  );
  const tl = session("hq", "running", "tl", null, "p");
  session("example-vm-9", "running", "engineer", CARD, "q");
  hqStore((s) => fail(s, CARD));
  const first = new FakeTracker([{ id: "s1", name: "Todo" }]);
  const second = new FakeTracker([{ id: "s1", name: "Todo" }]);
  second.put("A-1", "Todo");
  const o = sink();
  const code = await main(["verify", "--reset", CARD], {
    ...depsOf(
      hq,
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: tl, TEST_KEY: "fake" },
      "",
      o,
    ),
    tracker: fakeFactory({ one: first, two: second }).factory,
    transport,
  });
  expect(code).toBe(0);
  expect(first.comments).toHaveLength(0);
  expect(second.comments).toHaveLength(1);
  expect(second.comments[0]?.body).toContain("tl role");
  expect(calls).toEqual(["example-vm-9"]);
});

test("all-null legacy history keeps the remote host and audits the resolved project", async () => {
  const connection = {
    kind: "linear",
    workspace: "w",
    team: "A",
    api_key_env: "TEST_KEY",
    states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
  };
  writeFileSync(
    join(hq, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      verify_failure_limit: 3,
      connections: { one: connection, two: connection },
      projects: { p: { repo: "/p", connection: "one" }, q: { repo: "/q", connection: "two" } },
    }),
  );
  const tl = session("hq", "running", "tl", null, "q");
  session("example-vm-9", "running", "engineer", CARD, null);
  hqStore((s) => fail(s, CARD));
  const first = new FakeTracker([{ id: "s1", name: "Todo" }]);
  const second = new FakeTracker([{ id: "s1", name: "Todo" }]);
  second.put("A-1", "Todo");
  const o = sink();
  const code = await main(["verify", "--reset", CARD], {
    ...depsOf(
      hq,
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: tl, TEST_KEY: "fake" },
      "",
      o,
    ),
    tracker: fakeFactory({ one: first, two: second }).factory,
    transport,
  });
  expect(code).toBe(0);
  expect(calls).toEqual(["example-vm-9"]);
  expect(first.comments).toHaveLength(0);
  expect(second.comments).toHaveLength(1);
});

test("multi-project history selects a matching inferred or explicit project", async () => {
  writeFileSync(
    join(hq, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      verify_failure_limit: 3,
      projects: { p: { repo: "/p" }, q: { repo: "/q" } },
    }),
  );
  const tl = session("hq", "running", "tl", null, "p");
  session("example-vm-9", "running", "engineer", CARD, "p");
  session("example-vm-3", "running", "engineer", CARD, "q");
  hostStore("example-vm-9", (s) => fail(s, CARD));
  hostStore("example-vm-3", (s) => fail(s, CARD));
  const env = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: tl };
  const inferred = await reset(env);
  expect(inferred.code).toBe(0);
  expect(calls).toEqual(["example-vm-9"]);
  expect(failures("example-vm-9")).toBe(0);
  expect(failures("example-vm-3")).toBe(3);
  calls.length = 0;
  const o = sink();
  const explicit = await main(["verify", "--reset", CARD, "--project", "q"], {
    ...depsOf(hq, env, "", o),
    transport,
  });
  expect(explicit).toBe(0);
  expect(calls).toEqual(["example-vm-3"]);
  expect(failures("example-vm-3")).toBe(0);
});
