import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { TransportError } from "../../../src/remote/transport.ts";
import type { SessionError, SessionRef, SessionRunner } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { type RoutedCall, routedTransport } from "../../helpers/fake-worker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const KEY = "/keys/k";
const CONFIG = {
  claude_model: "claude-opus-5-5",
  machines: { hq: { slots: 4 }, vm: { slots: 1, ssh: { host: "vm.net", user: "dev", key: KEY } } },
};

const unexpected = async (): Promise<never> => {
  throw new Error("devd pane may only read a status and a pane");
};

/** A runner that answers `status` and `pane` only; any other call is a bug in the command. */
class PaneRunner implements SessionRunner {
  /** Each session's terminal text; a session without one gives a pane-failed error. */
  readonly panes = new Map<string, string>();
  /** Sessions whose unit runs but whose pane is gone. */
  readonly missing = new Set<string>();
  readonly paneCalls: { sessionId: string; lines: number }[] = [];
  /** Names of the state-changing calls made; always empty. */
  readonly stops: string[] = [];
  readonly resumes: string[] = [];
  readonly detached: string[] = [];
  readonly calls: string[] = [];
  start = unexpected;
  resume = unexpected;
  usage = unexpected;
  buckets = unexpected;
  idle = unexpected;
  activity = unexpected;
  machineSessions = unexpected;
  outsideWork = unexpected;
  detach = unexpected;
  once = unexpected;
  stop = unexpected;
  async status(): Promise<Result<"running" | "stopped", SessionError>> {
    return ok("running");
  }
  async sendKeys(): Promise<Result<void, SessionError>> {
    return err({ kind: "keys-failed", detail: "this runner types nothing" });
  }

  async pane(session: SessionRef, lines: number): Promise<Result<string, SessionError>> {
    this.paneCalls.push({ sessionId: session.sessionId, lines });
    const text = this.panes.get(session.sessionId);
    if (this.missing.has(session.sessionId))
      return err({ kind: "pane-failed", detail: "can't find pane", gone: true });
    return text === undefined ? err({ kind: "pane-failed", detail: "no such pane" }) : ok(text);
  }
  factory() {
    return () => this;
  }
}

const row = (over: Partial<NewSession>): NewSession => ({
  session_id: A,
  name: "eng:A-1",
  role: "engineer",
  card_id: "A-1",
  project: null,
  machine: "hq",
  runtime: "claude",
  handle: "h",
  cwd: "/w",
  status: "running",
  started_at: 1_000,
  ...over,
});

/** Answers a worker call the way the machine side does, from the verb and its stdin. */
type Route = (
  verb: string,
  request: Record<string, unknown>,
  call: RoutedCall,
) => Result<RunOutput, TransportError>;

const restores: (() => void)[] = [];
/** What `readOnly` reads from a setup. */
type Checked = {
  readonly runner: PaneRunner;
  readonly transport: { readonly calls: readonly RoutedCall[] };
  readonly storeCalls: readonly string[];
  readonly before: string;
  readonly tables: () => string;
};
const opened: Checked[] = [];
afterEach(() => {
  try {
    // Every test, whatever it asserts, also proves its commands wrote nothing.
    for (const s of opened.splice(0)) readOnly(s);
  } finally {
    for (const restore of restores.splice(0).reverse()) restore();
  }
});

function setup(rows: NewSession[] = [row({})], route?: Route) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  const dbPath = join(home, ".devd", "devd.db");
  const store = Store.open(dbPath, new FakeClock(1));
  if (!store.ok) throw new Error(store.error.kind);
  for (const r of rows) store.value.insertSession(r);
  store.value.close();
  const runner = new PaneRunner();
  const transport = routedTransport((call) => {
    const verb = call.argv[2] ?? "";
    const request: Record<string, unknown> = JSON.parse(call.opts.stdin ?? "{}");
    if (route === undefined) throw new Error("no remote call expected");
    return route(verb, request, call);
  });
  async function cli(argv: readonly string[], extra: Partial<CliDeps> = {}) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
      env: { HOME: home },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: runner.factory(),
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
      transport,
      ...extra,
    };
    const code = await main(argv, deps);
    return { code, out, err: errText };
  }
  /** The store's files, as text: every table, and the write-ahead log. */
  const dbBytes = () =>
    readdirSync(join(home, ".devd"))
      .filter((f) => f.startsWith("devd.db"))
      .map((f) => readFileSync(join(home, ".devd", f)).toString("latin1"))
      .join("\n");
  // The JSONL logger writes devd.log; only a log that was never created may read as empty.
  const logText = () => {
    const path = join(home, ".devd", "devd.log");
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  };
  /** Every row of every table, as JSON: a store write of any kind changes it. */
  const tables = () => {
    const db = new Database(dbPath, { readonly: true });
    try {
      const names = db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
        )
        .all();
      return JSON.stringify(
        names.map((t) => [t.name, db.query(`SELECT * FROM "${t.name}"`).all()]),
      );
    } finally {
      db.close();
    }
  };
  const before = tables();
  // Every Store method the command calls, by name, so a write cannot hide behind equal data.
  const storeCalls: string[] = [];
  for (const name of Object.getOwnPropertyNames(Store.prototype)) {
    const original = Reflect.get(Store.prototype, name);
    if (name === "constructor" || typeof original !== "function") continue;
    Reflect.set(Store.prototype, name, function (this: Store, ...args: unknown[]) {
      storeCalls.push(name);
      return Reflect.apply(original, this, args);
    });
    restores.push(() => Reflect.set(Store.prototype, name, original));
  }
  const made = {
    storeCalls,
    runner,
    transport,
    cli,
    dbBytes,
    logText,
    tables,
    before,
  };
  opened.push(made);
  return made;
}

const statusReply = (id: string, result: "running" | "stopped" = "running") =>
  ran(
    0,
    `${JSON.stringify({ result, session_id: id, name: "eng:A-2", handle: "h", cwd: "/w" })}\n`,
  );
const paneReply = (text: string) => ran(0, `${JSON.stringify({ result: "ok", text })}\n`);

/** The Store methods that only read; any other Store call by a pane read fails the test. */
const STORE_READS = new Set(["getSession", "listSessions", "close", "openOwnerMessages"]);

/** Asserts nothing that changes a session happened. */
function readOnly(s: Checked) {
  expect(s.runner.stops).toEqual([]);
  expect(s.runner.resumes).toEqual([]);
  expect(s.runner.detached).toEqual([]);
  expect(s.runner.calls).toEqual([]);
  expect(s.tables()).toBe(s.before);
  expect(s.storeCalls.filter((name) => !STORE_READS.has(name))).toEqual([]);
  for (const c of s.transport.calls) {
    expect(["status", "pane"]).toContain(c.argv[2] ?? "");
    expect(c.argv).toHaveLength(3);
  }
}

describe("devd pane (local)", () => {
  test("defaults to 40 lines, trims trailing blank lines and prints the text", async () => {
    const s = setup();
    s.runner.panes.set(A, "one\ntwo\n\n  \n\n");
    const r = await s.cli(["pane", "eng:A-1"]);
    expect(r).toEqual({ code: 0, out: "one\ntwo\n", err: "" });
    expect(s.runner.paneCalls).toEqual([{ sessionId: A, lines: 40 }]);
    readOnly(s);
  });

  test("addresses a session by id and by address", async () => {
    const s = setup();
    s.runner.panes.set(A, "x\n");
    expect((await s.cli(["pane", A, "--lines", "7"])).out).toBe("x\n");
    expect((await s.cli(["pane", "hq/eng:A-1", "--lines", "1"])).out).toBe("x\n");
    expect(s.runner.paneCalls.map((c) => c.lines)).toEqual([7, 1]);
  });

  test("--lines 200 reaches the runner as 200", async () => {
    const s = setup();
    s.runner.panes.set(A, "x\n");
    await s.cli(["pane", "eng:A-1", "--lines", "200"]);
    expect(s.runner.paneCalls).toEqual([{ sessionId: A, lines: 200 }]);
  });

  test.each(["0", "201", "x", "1.5", "-3", ""])(
    "--lines %p is a usage error that names the range and calls no runner",
    async (value) => {
      const s = setup();
      const r = await s.cli(["pane", "eng:A-1", "--lines", value]);
      expect(r.code).toBe(2);
      expect(r.out).toBe("");
      expect(r.err).toContain("1 to 200");
      expect(s.runner.paneCalls).toEqual([]);
      readOnly(s);
    },
  );

  test("a stopped session prints nothing, says no live pane and exits 1", async () => {
    const s = setup();
    s.runner.status = async () => ok("stopped");
    s.runner.panes.set(A, "stale\n");
    const r = await s.cli(["pane", "eng:A-1"]);
    expect(r).toEqual({ code: 1, out: "", err: "no live pane for eng:A-1\n" });
    expect(s.runner.paneCalls).toEqual([]);
    readOnly(s);
  });

  test("a running unit whose pane is gone says no live pane, not a runner error", async () => {
    const s = setup();
    s.runner.missing.add(A);
    const r = await s.cli(["pane", "eng:A-1"]);
    expect(r).toEqual({ code: 1, out: "", err: "no live pane for eng:A-1\n" });
    readOnly(s);
  });

  test("a gone row has no live pane", async () => {
    const s = setup([row({ status: "gone" })]);
    const r = await s.cli(["pane", "eng:A-1"]);
    expect(r).toEqual({ code: 1, out: "", err: "no live pane for eng:A-1\n" });
  });

  test("an unknown session gives the message devd stop gives", async () => {
    const s = setup();
    const r = await s.cli(["pane", "eng:NOPE-1"]);
    const stop = await s.cli(["stop", "eng:NOPE-1"]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toBe("devd pane: no session named eng:NOPE-1\n");
    expect(stop.err).toContain("no session named eng:NOPE-1");
  });

  test("a runner error prints its describe text and exits 1", async () => {
    const s = setup();
    const r = await s.cli(["pane", "eng:A-1"]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toBe("devd pane: could not read the session's terminal: no such pane\n");
  });

  test("the captured text reaches stdout only, never a log, stderr or the store", async () => {
    const s = setup();
    const sentinel = `SENTINEL-${crypto.randomUUID()}`;
    s.runner.panes.set(A, `${sentinel}\n`);
    const r = await s.cli(["pane", "eng:A-1"]);
    expect(r.out).toBe(`${sentinel}\n`);
    expect(r.err).not.toContain(sentinel);
    expect(s.logText()).not.toContain(sentinel);
    expect(s.dbBytes()).not.toContain(sentinel);
  });
});

describe("devd pane (remote)", () => {
  const remote = [row({ session_id: B, name: "eng:A-2", card_id: "A-2", machine: "vm" })];

  test("sends the pane verb with session_id and lines and prints the text", async () => {
    const s = setup(remote, (verb) => (verb === "status" ? statusReply(B) : paneReply("hi\n\n")));
    const r = await s.cli(["pane", "vm/eng:A-2", "--lines", "5"]);
    expect(r).toEqual({ code: 0, out: "hi\n", err: "" });
    const pane = s.transport.calls.filter((c) => c.argv[2] === "pane");
    expect(pane).toHaveLength(1);
    expect(pane[0]?.machine).toBe("vm");
    expect(pane[0]?.opts.stdin).toBe(`{"session_id":"${B}","lines":5}`);
    readOnly(s);
  });

  test("the default is 40 lines on the wire", async () => {
    const s = setup(remote, (verb) => (verb === "status" ? statusReply(B) : paneReply("hi\n")));
    await s.cli(["pane", "eng:A-2"]);
    const pane = s.transport.calls.find((c) => c.argv[2] === "pane");
    expect(pane?.opts.stdin).toBe(`{"session_id":"${B}","lines":40}`);
  });

  const failures: [string, Route][] = [
    [
      "an unreachable machine",
      (verb) =>
        verb === "status"
          ? statusReply(B)
          : err({ kind: "unreachable", machine: "vm", detail: "no route to host" }),
    ],
    [
      "a timeout",
      // hygiene-allow real-deadline: an expected value, not a wait.
      (verb) => (verb === "status" ? statusReply(B) : err({ kind: "timeout", timeoutMs: 30_000 })),
    ],
    [
      "a non-ok reply",
      (verb) =>
        verb === "status"
          ? statusReply(B)
          : ran(1, `${JSON.stringify({ result: "failed", reason: "tmux is gone" })}\n`),
    ],
  ];
  test.each(failures)("%s is a pane-failed error: printed, exit 1", async (_what, route) => {
    const s = setup(remote, route);
    const r = await s.cli(["pane", "eng:A-2"]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toContain("devd pane: could not read the session's terminal: machine vm: ");
    readOnly(s);
  });

  test("a running remote unit whose pane is gone says no live pane", async () => {
    const s = setup(remote, (verb) =>
      verb === "status" ? statusReply(B) : ran(0, `{"result":"no-pane","session_id":"${B}"}\n`),
    );
    const r = await s.cli(["pane", "eng:A-2"]);
    expect(r).toEqual({ code: 1, out: "", err: "no live pane for eng:A-2\n" });
    readOnly(s);
  });

  test("a stopped remote session has no live pane and no pane call is made", async () => {
    const s = setup(remote, (verb) =>
      verb === "status" ? statusReply(B, "stopped") : paneReply("x"),
    );
    const r = await s.cli(["pane", "eng:A-2"]);
    expect(r).toEqual({ code: 1, out: "", err: "no live pane for eng:A-2\n" });
    expect(s.transport.calls.some((c) => c.argv[2] === "pane")).toBe(false);
  });

  test("the captured text is not logged or stored on the remote path", async () => {
    const sentinel = `SENTINEL-${crypto.randomUUID()}`;
    const s = setup(remote, (verb) =>
      verb === "status" ? statusReply(B) : paneReply(`${sentinel}\n`),
    );
    const r = await s.cli(["pane", "eng:A-2"]);
    expect(r.out).toBe(`${sentinel}\n`);
    expect(r.err).not.toContain(sentinel);
    expect(s.logText()).not.toContain(sentinel);
    expect(s.dbBytes()).not.toContain(sentinel);
  });
});

describe("devd worker pane", () => {
  test("wire: ids A and B with 5 and 40 lines send exact JSON and reach the local runner", async () => {
    const both = [
      row({ session_id: A, name: "eng:A-1", machine: "vm" }),
      row({ session_id: B, name: "eng:A-2", card_id: "A-2", machine: "vm" }),
    ];
    // The machine side: the same store and fake runner answer the verb, from the stdin sent.
    const machine = setup(both);
    machine.runner.panes.set(A, "text of A\n");
    machine.runner.panes.set(B, "text of B\n");
    const sent: string[] = [];
    const hq = setup(both, (verb, _request, call) => {
      if (verb === "status") return statusReply(String(_request.session_id));
      sent.push(call.opts.stdin ?? "");
      return paneReply("x\n");
    });
    // Seeding hq's store ran through the machine's spy too; only calls from here count.
    machine.storeCalls.length = 0;
    await hq.cli(["pane", A, "--lines", "5"]);
    await hq.cli(["pane", B]);
    expect(sent).toEqual([`{"session_id":"${A}","lines":5}`, `{"session_id":"${B}","lines":40}`]);
    const panes = hq.transport.calls.filter((c) => c.argv[2] === "pane");
    expect(panes.map((c) => c.argv)).toEqual([
      ["devd", "worker", "pane"],
      ["devd", "worker", "pane"],
    ]);
    for (const [i, stdin] of sent.entries()) {
      const r = await machine.cli(["worker", "pane"], { readStdin: async () => stdin });
      expect(r.code).toBe(0);
      expect(JSON.parse(r.out)).toEqual({
        result: "ok",
        text: i === 0 ? "text of A\n" : "text of B\n",
      });
    }
    expect(machine.runner.paneCalls).toEqual([
      { sessionId: A, lines: 5 },
      { sessionId: B, lines: 40 },
    ]);
    readOnly(machine);
    readOnly(hq);
  });

  test.each([
    `{"session_id":"${A}","lines":0}`,
    `{"session_id":"${A}","lines":201}`,
    `{"session_id":"${A}"}`,
    `{"session_id":"${A}","lines":5,"extra":1}`,
  ])("a bad request %s is refused and reads nothing", async (stdin) => {
    const s = setup();
    const r = await s.cli(["worker", "pane"], { readStdin: async () => stdin });
    expect(r.code).toBe(2);
    expect(s.runner.paneCalls).toEqual([]);
    readOnly(s);
  });

  test("a pane that is gone answers no-pane", async () => {
    const s = setup([row({ session_id: A })]);
    s.runner.missing.add(A);
    const r = await s.cli(["worker", "pane"], {
      readStdin: async () => `{"session_id":"${A}","lines":5}`,
    });
    expect(r).toEqual({ code: 0, out: `{"result":"no-pane","session_id":"${A}"}\n`, err: "" });
    readOnly(s);
  });

  test("an unknown session answers unknown", async () => {
    const s = setup();
    const r = await s.cli(["worker", "pane"], {
      readStdin: async () => `{"session_id":"${B}","lines":5}`,
    });
    expect(r.out).toBe(`{"result":"unknown","session_id":"${B}"}\n`);
    readOnly(s);
  });
});

describe("roles/tl-reference.md", () => {
  test("holds the pane sentence once", () => {
    const text = readFileSync(join(import.meta.dir, "../../../roles/tl-reference.md"), "utf8");
    const sentence = "run `devd pane <session>` and read the output file it names.";
    expect(text.split(sentence)).toHaveLength(2);
  });
});
