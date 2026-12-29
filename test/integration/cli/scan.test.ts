import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { type ExitReason, type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { TransportError } from "../../../src/remote/transport.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import { runnerFor } from "../../../src/sessions/remote-runner.ts";
import { describeSessionError, type SessionError } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { routedTransport } from "../../helpers/fake-worker.ts";
import { DIM_WORDS, EMPTY, stripSgr } from "../../helpers/pane-fixtures.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const H = 3_600_000;
const YES: true = true;
const KEY = "/keys/k";
const CONFIG = {
  claude_model: "claude-opus-5-5",
  machines: { hq: { slots: 4 }, vm: { slots: 1, ssh: { host: "vm.net", user: "dev", key: KEY } } },
};
const QUIET_PANE = ["", "─".repeat(40), "❯ ", "─".repeat(40)].join("\n");
const VERB_TIMEOUT_MS = 30_000;
const USAGE =
  "usage: devd scan --tl <project> [--json]\n\nPrints one row per Engineer of <project> that needs a look, with an attention word. Read-only.\n";

let seq = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

type Spec = {
  readonly card: string;
  readonly project?: string;
  readonly role?: NewSession["role"];
  readonly machine?: string;
  readonly status?: NewSession["status"];
  readonly exit?: ExitReason | null;
  /** Ages (ms before NOW) of the session.exit events to record. */
  readonly exitAges?: readonly number[];
  readonly startedAt?: number;
  readonly reason?: string;
  readonly msgs?: readonly {
    to: "id" | "name";
    age: number;
    kind?: "message" | "ask";
    acked?: boolean;
  }[];
  readonly status_read?: "running" | "stopped" | SessionError;
  readonly quiet?: number;
  readonly tool?: boolean;
  readonly idle?: number | null | SessionError;
  readonly pane?: string | SessionError;
  readonly activityErr?: SessionError;
};

function seedGone(store: Store, clock: FakeClock, id: string, name: string, s: Spec): void {
  const to = (age: number) => clock.advance(NOW - age - clock.now());
  to(s.exitAges?.[0] ?? H);
  if (s.reason !== undefined)
    store.appendEvent("card.blocked", { session: id, card: s.card, reason: s.reason });
  store.recordSessionExit(id, s.exit ?? null);
  for (const age of s.exitAges?.slice(1) ?? []) {
    to(age);
    store.appendEvent("session.exit", { session: id, name, reason: s.exit ?? null });
  }
  to(0);
}

function seedMessages(store: Store, clock: FakeClock, id: string, name: string, s: Spec): void {
  for (const m of s.msgs ?? []) {
    clock.advance(NOW - m.age - clock.now());
    const n = store.addMessage({
      kind: "session-tell",
      type: m.kind ?? "ask",
      from: "tl:p",
      to: m.to === "id" ? id : name,
      text: "hi",
    });
    if (m.acked) store.ackMessages([n], [id, name]);
  }
  clock.advance(NOW - clock.now());
}

function seedReads(runner: FakeSessionRunner, id: string, s: Spec): void {
  const status = s.status_read ?? "running";
  runner.statusOf.set(id, typeof status === "object" ? err(status) : ok(status));
  const reading = { quiet_s: s.quiet ?? 0, tool_running: s.tool ?? false };
  runner.activityOf.set(id, s.activityErr ? err(s.activityErr) : ok(reading));
  const idle = s.idle ?? null;
  runner.idleOf.set(id, typeof idle === "object" && idle !== null ? err(idle) : ok(idle));
  const pane = s.pane ?? QUIET_PANE;
  runner.paneOf.set(id, typeof pane === "string" ? ok(pane) : err(pane));
}

function seedOne(store: Store, clock: FakeClock, runner: FakeSessionRunner, s: Spec) {
  const id = uuid();
  const status = s.status ?? "running";
  const name = s.role === "tl" ? `tl:${s.project ?? "p"}` : `eng:${s.card}`;
  store.insertSession({
    session_id: id,
    name,
    role: s.role ?? "engineer",
    card_id: s.role === "tl" ? null : s.card,
    project: s.project ?? "p",
    machine: s.machine ?? "hq",
    runtime: "fake",
    handle: id,
    cwd: "/w",
    status: "running",
    started_at: s.startedAt ?? 1_000,
  });
  if (status === "gone") seedGone(store, clock, id, name, s);
  if (status === "waiting-in-hook") store.setSessionLive(id, status);
  if (status === "unreachable")
    store.markSessionUnreachable(id, {
      error: "previous connection timed out",
      power_state: null,
      last_activity_at: null,
      liveness: null,
    });
  seedMessages(store, clock, id, name, s);
  if (status !== "gone") seedReads(runner, id, s);
  return { id, key: `${s.card}/${s.machine ?? "hq"}/${status}` };
}

function setup(
  specs: readonly Spec[],
  transport = routedTransport(() => ran(0, "")),
  config: object = CONFIG,
) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(NOW);
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new FakeSessionRunner(async () => {
    throw new Error("devd scan runs no devd call");
  });
  const ids = new Map<string, string>();
  const noExit: string[] = [];
  for (const sp of specs) {
    const { id, key } = seedOne(store, clock, runner, sp);
    ids.set(key, id);
    if (sp.status === "gone" && sp.exitAges?.length === 0) noExit.push(id);
  }
  store.close();
  // A session that ended with no recorded event: the fixture removes the event the exit wrote.
  const raw = new Database(dbPath);
  for (const id of noExit)
    raw
      .query(
        "DELETE FROM events WHERE kind = 'session.exit' AND json_extract(data, '$.session') = ?",
      )
      .run(id);
  raw.close();
  const tables = () => {
    const db = new Database(dbPath, { readonly: true });
    try {
      const names = db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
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
  const gitCalls: string[] = [];
  async function cli(argv: readonly string[]) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock: new FakeClock(NOW),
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
      git: (d) => {
        const real = gitRunner(d);
        return new Proxy(real, {
          get(target, prop) {
            gitCalls.push(String(prop));
            return Reflect.get(target, prop);
          },
        });
      },
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
      transport,
    };
    const code = await main(argv, deps);
    return { code, out, err: errText };
  }
  return { cli, gitCalls, runner, ids, tables, before, transport };
}

const Rows = z.object({ rows: z.array(z.record(z.string(), z.unknown())) });
const rowsOf = (out: string) => Rows.parse(JSON.parse(out)).rows;
const calls = (r: FakeSessionRunner) => r.reads.map((c) => `${c.verb}:${c.sessionId}`);

/** A whole expected row, every key in the documented order. */
function want(card: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  const machine = typeof over.machine === "string" ? over.machine : "hq";
  return {
    address: `${machine}/eng:${card}`,
    card_id: card,
    machine,
    state: "running",
    exit_reason: null,
    idle_s: null,
    quiet_s: 0,
    tool_running: false,
    blocked_reason: null,
    unread_count: 0,
    unread_age_s: null,
    attention: "ok",
    error: null,
    ...over,
  };
}
/** What a gone row reads: no read was made. */
const GONE = { state: "gone", quiet_s: null, tool_running: null };

/** The stdout of a successful `--json` run holds exactly these rows. */
function expectRows(r: { code: number; out: string; err: string }, rows: unknown[]) {
  expect(r.code).toBe(0);
  expect(r.err).toBe("");
  expect(r.out).toBe(`${JSON.stringify({ rows })}\n`);
}
const json = (s: {
  cli: (a: readonly string[]) => Promise<{ code: number; out: string; err: string }>;
}) => s.cli(["scan", "--tl", "p", "--json"]);

const MSG_A6: NonNullable<Spec["msgs"]> = [
  { to: "id", age: 7 * 60_000 },
  { to: "name", age: 2 * 60_000 },
  { to: "name", age: 3 * 60_000, acked: true },
  { to: "name", age: 25 * H, kind: "message" },
];
const PROMPT_DIALOG = "Quick safety check\n❯ 1. Yes\nEnter to confirm · Esc to cancel";
/** Criterion 2's fixture. */
const VALUES: Spec[] = [
  { card: "A-1", tool: true },
  { card: "A-2", idle: 400, quiet: 380 },
  { card: "A-3", status: "gone", exit: "blocked", reason: "needs a key", exitAges: [H] },
  { card: "A-4", status: "gone", exit: null, exitAges: [H] },
  { card: "A-5", pane: PROMPT_DIALOG },
  { card: "A-6", msgs: MSG_A6 },
  { card: "A-7", msgs: [{ to: "name", age: 61_900 }] },
  {
    card: "A-8",
    status: "gone",
    exit: "blocked",
    reason: "needs a key",
    exitAges: [H],
    msgs: [{ to: "name", age: 90_000 }],
  },
  { card: "A-9", status: "gone", exit: null, exitAges: [H], msgs: [{ to: "name", age: 90_000 }] },
];
const VALUES_WANT = [
  want("A-1", { tool_running: true }),
  want("A-2", { idle_s: 400, quiet_s: 380, attention: "quiet" }),
  want("A-3", {
    ...GONE,
    exit_reason: "blocked",
    blocked_reason: "needs a key",
    attention: "blocked",
  }),
  want("A-4", { ...GONE, attention: "gone" }),
  want("A-5", { attention: "waiting-input" }),
  want("A-6", { unread_count: 2, unread_age_s: 420, attention: "unread" }),
  want("A-7", { unread_count: 1, unread_age_s: 61, attention: "unread" }),
  want("A-8", {
    ...GONE,
    exit_reason: "blocked",
    blocked_reason: "needs a key",
    unread_count: 1,
    unread_age_s: 90,
    attention: "blocked",
  }),
  want("A-9", { ...GONE, unread_count: 1, unread_age_s: 90, attention: "gone" }),
];

describe("devd scan: selection", () => {
  const recoveryReads: [string, NonNullable<Spec["status_read"]>, string][] = [
    ["recovered and stopped", "stopped", "gone"],
    ["recovered and running", "running", "ok"],
    ["still unreachable", { kind: "status-failed", detail: "still down" }, "unreachable"],
  ];
  for (const [label, status_read, attention] of recoveryReads) {
    test(`re-reads a previously unreachable session: ${label}`, async () => {
      const s = setup([{ card: "A-1", status: "unreachable", status_read }]);
      const r = await json(s);
      expect(r.code).toBe(0);
      expect(rowsOf(r.out)).toHaveLength(1);
      expect(rowsOf(r.out)[0]).toMatchObject({ card_id: "A-1", attention });
      expect(s.runner.reads.some((read) => read.verb === "status")).toBe(true);
      expect(s.tables()).toBe(s.before);
    });
  }

  test("picks the newest row of each card and the recent gone rows", async () => {
    const specs: Spec[] = [
      { card: "A-1" },
      { card: "A-2", status: "gone", exit: "wall-time", exitAges: [2 * H] },
      { card: "A-3", status: "gone", exit: "blocked", exitAges: [23 * H, 30 * H] },
      { card: "A-4", status: "gone", exit: "blocked", exitAges: [86_400_000] },
      { card: "A-5", status: "gone", exit: "blocked", exitAges: [86_400_001] },
      { card: "A-6", status: "gone", exit: "done", exitAges: [H] },
      { card: "A-7", status: "gone", exit: "stop", exitAges: [H] },
      { card: "A-8", status: "gone", exit: null, exitAges: [] },
      { card: "A-9", status: "gone", exit: "done", exitAges: [H] },
      { card: "A-9" },
      { card: "A-10", status: "waiting-in-hook" },
      { card: "A-11", status: "gone", exit: "done", exitAges: [H], startedAt: 2_000 },
      { card: "A-11" },
      { card: "TL", role: "tl" },
      { card: "B-1", project: "q" },
      { card: "C-1", project: "p2" },
      { card: "C-2", project: "P" },
      { card: "A-12", status: "gone", exit: "wall-time", exitAges: [] },
      { card: "A-13", status: "gone", exit: "blocked", exitAges: [] },
    ];
    // Cards in reverse order; rows of one card keep their order (a name is unique among live rows).
    const byCard = new Map<string, Spec[]>();
    for (const sp of specs) byCard.set(sp.card, [...(byCard.get(sp.card) ?? []), sp]);
    const s = setup([...byCard.values()].reverse().flat());
    const r = await json(s);
    expectRows(r, [
      want("A-1"),
      want("A-10", { state: "waiting-in-hook" }),
      want("A-2", { ...GONE, exit_reason: "wall-time", attention: "gone" }),
      want("A-3", { ...GONE, exit_reason: "blocked", attention: "blocked" }),
      want("A-4", { ...GONE, exit_reason: "blocked", attention: "blocked" }),
      want("A-9"),
    ]);
    const live = ["A-1/hq/running", "A-9/hq/running", "A-10/hq/waiting-in-hook"].map(
      (k) => s.ids.get(k) ?? "",
    );
    const a10 = live[2] ?? "";
    expect(calls(s.runner).filter((c) => c.endsWith(a10))).toEqual(
      ["status", "activity", "idle", "pane"].map((v) => `${v}:${a10}`),
    );
    expect(s.runner.reads.every((c) => c.verb !== "pane" || c.lines === 40)).toBe(true);
    // Four reads for each included live row; none names a gone or excluded row.
    expect(s.runner.reads).toHaveLength(12);
    expect(s.runner.reads.every((c) => live.includes(c.sessionId))).toBe(true);
    for (const id of live)
      expect(s.runner.reads.filter((c) => c.sessionId === id).map((c) => c.verb)).toEqual([
        "status",
        "activity",
        "idle",
        "pane",
      ]);
    expect(s.tables()).toBe(s.before);
  });
});

describe("devd scan: values", () => {
  test("whole row objects", async () => {
    const s = setup(VALUES);
    const r = await json(s);
    expectRows(r, VALUES_WANT);
    expect(JSON.stringify(rowsOf(r.out)[0])).toBe(JSON.stringify(VALUES_WANT[0]));
    expect(r.out).toContain(
      '{"address":"hq/eng:A-8","card_id":"A-8","machine":"hq","state":"gone","exit_reason":"blocked","idle_s":null,"quiet_s":null,"tool_running":null,"blocked_reason":"needs a key","unread_count":1,"unread_age_s":90,"attention":"blocked","error":null}',
    );
  });
});

describe("devd scan: plain-text panes", () => {
  const strip = stripSgr;
  test("a dim suggestion in plain text gives the attention an empty prompt gives, no styled read", async () => {
    const s = setup([
      { card: "A-1", pane: strip(EMPTY) },
      { card: "A-2", pane: strip(DIM_WORDS) },
    ]);
    const r = await json(s);
    const attention = z
      .array(z.object({ attention: z.string() }))
      .parse(rowsOf(r.out))
      .map((x) => x.attention);
    expect(attention[0]).toBe(attention[1]);
    expect(s.runner.paneCalls.length).toBeGreaterThan(0);
    expect(s.runner.paneCalls.every((c) => c.styled === undefined)).toBe(true);
  });
});

describe("devd scan: faults", () => {
  const e = (
    kind: "status-failed" | "idle-failed" | "pane-failed",
    gone?: boolean,
  ): SessionError =>
    kind === "pane-failed"
      ? { kind, detail: "boom", ...(gone === true ? { gone: YES } : {}) }
      : { kind, detail: "boom" };
  const base: Spec = {
    card: "A-2",
    quiet: 380,
    tool: false,
    idle: 400,
    msgs: [{ to: "name", age: 10_000 }],
  };
  const run = async (over: Partial<Spec>, expected: Record<string, unknown>, verbs: string[]) => {
    const s = setup([{ card: "A-1" }, { ...base, ...over }]);
    const r = await json(s);
    expectRows(r, [want("A-1"), want("A-2", { unread_count: 1, unread_age_s: 10, ...expected })]);
    // The sessions are read side by side, so A-2's reads are told apart by its id, not position.
    const a1 = s.ids.get("A-1/hq/running");
    expect(a1).toBeDefined();
    expect(s.runner.reads.filter((c) => c.sessionId !== a1).map((c) => c.verb)).toEqual(verbs);
  };
  const nulls = { quiet_s: null, tool_running: null, idle_s: null };
  const kept = { quiet_s: 380, tool_running: false, idle_s: 400 };

  test("status fails", async () => {
    const error = e("status-failed");
    await run(
      { status_read: error },
      { ...nulls, attention: "unreachable", error: describeSessionError(error) },
      ["status"],
    );
  });
  test("activity fails", async () => {
    const error = e("idle-failed");
    await run(
      { activityErr: error },
      { ...nulls, attention: "unreachable", error: describeSessionError(error) },
      ["status", "activity"],
    );
  });
  test("idle fails", async () => {
    const error = e("idle-failed");
    await run(
      { idle: error },
      { ...kept, idle_s: null, attention: "unreachable", error: describeSessionError(error) },
      ["status", "activity", "idle"],
    );
  });
  test("pane fails", async () => {
    const error = e("pane-failed");
    await run(
      { pane: error },
      { ...kept, attention: "unreachable", error: describeSessionError(error) },
      ["status", "activity", "idle", "pane"],
    );
  });
  test("pane fails with gone", async () => {
    await run({ pane: e("pane-failed", true) }, { ...kept, attention: "gone" }, [
      "status",
      "activity",
      "idle",
      "pane",
    ]);
  });
  test("status stopped", async () => {
    await run({ status_read: "stopped" }, { ...nulls, attention: "gone" }, ["status"]);
  });
});

describe("devd scan: remote", () => {
  const worker = (verb: string, request: Record<string, unknown>) => {
    if (verb !== "scan") return ran(2, "", "devd worker: unknown command");
    const ids = z.array(z.string()).parse(request.session_ids);
    const sessions = ids.map((id) => ({
      session_id: id,
      status: { result: "running", session_id: id, name: "eng:A-2", handle: "h", cwd: "/w" },
      activity: { result: "ok", session_id: id, quiet_s: 0, tool_running: false },
      idle: { result: "ok", session_id: id, idle_s: null },
      pane: { result: "ok", text: QUIET_PANE },
    }));
    return ran(0, `${JSON.stringify({ result: "ok", sessions })}\n`);
  };
  const unreachable = () => err<TransportError>({ kind: "unreachable", detail: "no route" });

  test("a running row on vm makes one scan call with the verb timeout", async () => {
    const transport = routedTransport((c) =>
      worker(c.argv[2] ?? "", JSON.parse(c.opts.stdin ?? "{}")),
    );
    const s = setup([{ card: "A-2", machine: "vm" }], transport);
    expectRows(await json(s), [want("A-2", { machine: "vm" })]);
    expect(transport.calls.map((c) => [c.machine, c.argv[2], c.opts.timeoutMs])).toEqual([
      ["vm", "scan", VERB_TIMEOUT_MS],
    ]);
    expect(transport.calls[0]?.opts.stdin).toBe(
      JSON.stringify({ session_ids: [s.ids.get("A-2/vm/running")], lines: 40 }),
    );
  });

  test("an unreachable vm makes one scan call; gone rows make none", async () => {
    const transport = routedTransport(unreachable);
    const s = setup(
      [
        { card: "A-1" },
        { card: "A-2", machine: "vm" },
        { card: "A-3", machine: "vm", status: "gone", exit: "blocked", reason: "x", exitAges: [H] },
      ],
      transport,
    );
    const r = await json(s);
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]?.argv[2]).toBe("scan");
    expect(transport.calls[0]?.opts.timeoutMs).toBe(VERB_TIMEOUT_MS);
    // The error the remote runner's status gives for the same failing transport.
    const probe = routedTransport(unreachable);
    const status = await runnerFor("vm", workerClient(probe), s.runner).status({
      sessionId: s.ids.get("A-2/vm/running") ?? "",
      name: "eng:A-2",
      runtime: "fake",
      handle: "h",
    });
    if (status.ok) throw new Error("the probe transport should fail");
    const error = describeSessionError(status.error);
    expect(error).toContain("machine vm:");
    expectRows(r, [
      want("A-1"),
      want("A-2", {
        machine: "vm",
        quiet_s: null,
        tool_running: null,
        attention: "unreachable",
        error,
      }),
      want("A-3", {
        ...GONE,
        machine: "vm",
        exit_reason: "blocked",
        blocked_reason: "x",
        attention: "blocked",
      }),
    ]);
  });
});

describe("devd scan: text and usage", () => {
  test("text lines", async () => {
    const s = setup(VALUES.slice(0, 5));
    const r = await s.cli(["scan", "--tl", "p"]);
    expect(r).toEqual({
      code: 0,
      err: "",
      out: [
        "hq/eng:A-1  running  idle -  tool yes  unread 0  ok",
        "hq/eng:A-2  running  idle 400s  tool no  unread 0  quiet",
        "hq/eng:A-3  gone  idle -  tool -  unread 0  blocked",
        "hq/eng:A-4  gone  idle -  tool -  unread 0  gone",
        "hq/eng:A-5  running  idle -  tool no  unread 0  waiting-input",
        "",
      ].join("\n"),
    });
  });

  test("no rows", async () => {
    const s = setup([]);
    expect(await s.cli(["scan", "--tl", "e", "--json"])).toEqual({
      code: 0,
      out: '{"rows":[]}\n',
      err: "",
    });
    expect(await s.cli(["scan", "--tl", "e"])).toEqual({ code: 0, out: "", err: "" });
  });

  test.each([
    [["scan"], "--tl"],
    [["scan", "--tl"], "--tl"],
    [["scan", "--tl", "p", "extra"], "extra"],
    [["scan", "--tl", "p", "--all"], "--all"],
  ])("%p is a usage error", async (argv, named) => {
    const s = setup([]);
    const r = await s.cli(argv);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    const nl = r.err.indexOf("\n");
    const first = r.err.slice(0, nl);
    expect(first.startsWith("devd scan: ")).toBe(true);
    expect(first).toContain(named);
    expect(r.err.slice(nl + 1)).toBe(USAGE);
  });
});

describe("devd scan: read-only", () => {
  test("calls only store reads and no mutating runner call", async () => {
    const calls: string[] = [];
    let depth = 0;
    const restores: (() => void)[] = [];
    for (const name of Object.getOwnPropertyNames(Store.prototype)) {
      const original = Reflect.get(Store.prototype, name);
      if (name === "constructor" || typeof original !== "function") continue;
      Reflect.set(Store.prototype, name, function (this: Store, ...a: unknown[]) {
        if (depth === 0) calls.push(name);
        depth++;
        try {
          return Reflect.apply(original, this, a);
        } finally {
          depth--;
        }
      });
      restores.push(() => Reflect.set(Store.prototype, name, original));
    }
    try {
      const s = setup(VALUES);
      calls.length = 0;
      const r = await json(s);
      expectRows(r, VALUES_WANT);
      const allowed = new Set([
        "listSessions",
        "latestExitTimes",
        "blockedReason",
        "pendingMessages",
        "close",
      ]);
      expect(calls.filter((c) => !allowed.has(c))).toEqual([]);
      expect(s.tables()).toBe(s.before);
      expect(s.runner.specs).toEqual([]);
      expect(s.runner.stops).toEqual([]);
      expect(s.runner.resumes).toEqual([]);
      expect(s.runner.detached).toEqual([]);
      expect(s.runner.onceRequests).toEqual([]);
      expect(s.runner.keysCalls).toEqual([]);
      expect(s.gitCalls).toEqual([]);
    } finally {
      for (const f of restores) f();
    }
  });
});

describe("usage-limit", () => {
  const limited = (line: string): Spec => ({
    card: "C-1",
    quiet: 120,
    pane: `work\n${line}`,
  });
  const attentionOf = async (spec: Spec, config?: object) => {
    const r = await json(setup([spec], undefined, config));
    expect(r.code).toBe(0);
    return rowsOf(r.out)[0]?.attention;
  };

  test("the default patterns mark a pane that shows the limit", async () => {
    expect(await attentionOf(limited("usage limit reached"), CONFIG)).toBe("usage-limit");
  });
  test("tick.usage_limit_patterns replaces the defaults", async () => {
    const config = { ...CONFIG, tick: { usage_limit_patterns: ["quota gone"] } };
    expect(await attentionOf(limited("quota gone"), config)).toBe("usage-limit");
    expect(await attentionOf(limited("usage limit reached"), config)).not.toBe("usage-limit");
  });
});
