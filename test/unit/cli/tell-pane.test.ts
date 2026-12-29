import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import * as tellModule from "../../../src/cli/messages.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type {
  PaneReading,
  SessionError,
  SessionRef,
  SessionRunner,
  StopOutcome,
} from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { routedTransport } from "../../helpers/fake-worker.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import * as box from "../../helpers/pane-fixtures.ts";
import { tempDir } from "../../helpers/tmp.ts";

const A1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const A2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OLD = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const VM = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const KEY = "/keys/k";
const CONFIG = {
  claude_model: "claude-opus-5-5",
  machines: { hq: { slots: 4 }, vm: { slots: 1, ssh: { host: "vm.net", user: "dev", key: KEY } } },
};
const RULE = "─".repeat(40);
const P = box.EMPTY;
const DRAFT = ["", RULE, "❯ draft", RULE].join("\n");
const SPINNER = box.SPINNER;
const DIALOG = ["Quick safety check", "❯ 1. Yes", "Enter to confirm · Esc to cancel"].join("\n");

const TELL_USAGE = `usage: devd tell <to> <text> [--wait-for <prereq> --owner <addr> --clears-on <card> --next <action>] [--pane | --reply-to <id>] [--kind <kind>] [--urgency <high|med|low>] [--card <id>] [--incident <id> [--evidence <id>]]

  --card <id>
          name the card a BLOCKED message to owner holds up; devd sessions shows the wait
  <to>    em, tl (the TL of your project), tl:<project>, eng:<card>, owner or a session id
  --pane  type the text into the session's empty prompt now; else queued as usual.
          Refuses with "session is busy" while a turn runs; "changed failed" means the
          prompt changed before Enter
  --reply-to <id>
          point at an earlier message between you and <to>, in either direction. Cannot
          be used with --pane
  --kind <kind>
          the kind of a push to owner; spec-pass, card-filed, hand-fix and tick-error
          are never pushed
  --urgency <high|med|low>
          how soon the message matters; the tick decides from it when to wake <to>.
          Default high
  --wait-for <prereq> --owner <addr> --clears-on <card> --next <action>
          record a wait instead of a message: nothing is sent to <to>, and a repeat of the same
          <to> and <prereq> records nothing. When <card> is Done the tick tells <owner> <action> once

Stores a message for <to>. Prints queued <id>, or refused <reason> (exit 1) for an address
that names no role or session. A role without a live session gets the message later.
`;
const ASK_USAGE =
  "usage: devd ask <to> <question> [--reply-to <id>] [--card <id>] [--class <class>] [--default <action> [--timeout <hours>]] [--kind <ask_kind>] [--key <text>] [--incident <id> [--evidence <id>]]\n\n  --reply-to <id>  point at an earlier message between you and <to>, in either direction\n  --card <id>      name the card the ask is about; an open ask holds that card against an auto resume\n  --class <class>  required for an ask to owner: review-cap-raise, spec-cap-raise, verify-reset, milestone-move, goal, money, credential, new-vm, owner-decision\n  --default <action>  required for an ask to owner: the action taken if no answer comes\n  --timeout <hours>   hours to wait for the owner before the default is taken (default 4)\n  --kind <ask_kind>   the kind of an ask to owner: owner-decision, scope-extension; with --class owner-decision it defaults to owner-decision\n  --key <text>        a second ask from you with this key stores nothing and prints the first id\n\nStores a question for <to> and prints its id. End your turn: the answer comes as a message.\n";
const TEXT_ERROR = "devd tell: --pane text must have no control characters\n";

const row = (over: Partial<NewSession>): NewSession => ({
  session_id: A1,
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

const gone = (over: Partial<NewSession>) => row({ status: "gone", ...over });

type Keys = { readonly text: string } | "Enter";
type Reading = Result<PaneReading, SessionError>;
const reading = (tool_running: boolean | null): Reading => ok({ quiet_s: 0, tool_running });
const paneFailed = (gone?: true): SessionError => ({
  kind: "pane-failed",
  detail: "no such pane",
  ...(gone === true ? { gone } : {}),
});

/** Records every call, by session; a call the command may not make is not defined. */
class TellRunner implements SessionRunner {
  /** One reply per read; the last one repeats. */
  readonly panes = new Map<string, Result<string, SessionError> | Result<string, SessionError>[]>();
  readonly reads = new Map<string, number>();
  readonly activities = new Map<string, Reading>();
  readonly trace: string[] = [];
  /** The text typed and not yet entered, per session: a single-reply pane echoes it. */
  readonly typed = new Map<string, string>();
  readonly bySession: [string, string][] = [];
  constructor(trace: string[]) {
    this.trace = trace;
  }
  #note(ref: SessionRef, call: string) {
    this.trace.push(call);
    this.bySession.push([ref.sessionId, call]);
  }
  async pane(
    ref: SessionRef,
    lines: number,
    opts?: { readonly styled?: boolean },
  ): Promise<Result<string, SessionError>> {
    // An unstyled read from the command fails the test by assertion.
    expect(opts?.styled).toBe(true);
    this.#note(ref, `pane(${lines},styled)`);
    const reply = this.panes.get(ref.sessionId) ?? err(paneFailed());
    const typed = this.typed.get(ref.sessionId);
    if (!Array.isArray(reply))
      return typed !== undefined && reply.ok ? ok(box.boxOf(typed)) : reply;
    const n = this.reads.get(ref.sessionId) ?? 0;
    this.reads.set(ref.sessionId, n + 1);
    return reply[Math.min(n, reply.length - 1)] ?? err(paneFailed());
  }
  async activity(ref: SessionRef): Promise<Reading> {
    this.#note(ref, "activity");
    return this.activities.get(ref.sessionId) ?? reading(false);
  }
  async sendKeys(ref: SessionRef, keys: Keys): Promise<Result<void, SessionError>> {
    this.#note(ref, `sendKeys(${JSON.stringify(keys)})`);
    if (keys === "Enter") this.typed.delete(ref.sessionId);
    else this.typed.set(ref.sessionId, keys.text);
    return ok(undefined);
  }
  /** Runs inside each `resume` call, to read the store at that moment. */
  onResume: () => void = () => {};
  async resume(ref: SessionRef): Promise<Result<void, SessionError>> {
    this.#note(ref, "resume");
    this.onResume();
    return ok(undefined);
  }
  async stop(ref: SessionRef): Promise<Result<StopOutcome, SessionError>> {
    this.#note(ref, "stop");
    return ok("stopped");
  }
  async status(): Promise<never> {
    throw new Error("tell --pane reads no status");
  }
  start = async (): Promise<never> => {
    throw new Error("unexpected start");
  };
  usage = this.start;
  buckets = this.start;
  idle = this.start;
  machineSessions = this.start;
  outsideWork = this.start;
  detach = this.start;
  once = this.start;
  factory() {
    return () => this;
  }
}

const restores: (() => void)[] = [];
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
});

type Spy = (deps: CliDeps, command: string, to: string) => Promise<void>;

/** The text a worker `keys` call leaves in the box: null after Enter. */
const workerTyped = (stdin: string | undefined): string | null => {
  const keys = JSON.parse(stdin ?? "{}");
  return keys.enter === true ? null : (keys.text ?? null);
};
const boxOrEmpty = (typed: string | null): string => (typed === null ? P : box.boxOf(typed));

function setup(rows: NewSession[], panes: Record<string, string | string[]> = { [A1]: P }) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  for (const r of rows) insertOpen(opened.value, r);
  opened.value.close();

  const trace: string[] = [];
  const runner = new TellRunner(trace);
  for (const [id, text] of Object.entries(panes))
    runner.panes.set(id, Array.isArray(text) ? text.map((t) => ok(t)) : ok(text));
  let typedOnWorker: string | null = null;
  const worker: { verb: string; machine: string; stdin: string }[] = [];
  const transport = routedTransport((call) => {
    const verb = call.argv[2] ?? "";
    worker.push({ verb, machine: call.machine, stdin: call.opts.stdin ?? "" });
    trace.push(`worker ${verb}`);
    if (verb === "keys") typedOnWorker = workerTyped(call.opts.stdin);
    if (verb === "pane")
      return ran(0, `${JSON.stringify({ result: "ok", text: boxOrEmpty(typedOnWorker) })}\n`);
    if (verb === "activity") {
      const id = JSON.parse(call.opts.stdin ?? "{}").session_id;
      return ran(
        0,
        `${JSON.stringify({ result: "ok", session_id: id, quiet_s: 0, tool_running: false })}\n`,
      );
    }
    return ran(0, `${JSON.stringify({ result: "ok" })}\n`);
  });

  // The store calls the trace records, with the id addMessage returned.
  const addCalls: string[] = [];
  const addMessage = Store.prototype.addMessage;
  Store.prototype.addMessage = function (this: Store, ...args: Parameters<Store["addMessage"]>) {
    const id = addMessage.apply(this, args);
    const m = args[0];
    trace.push(`addMessage(${m.type},${m.from},${m.to},${m.text}) -> ${id}`);
    addCalls.push(m.to);
    return id;
  };
  const ackMessages = Store.prototype.ackMessages;
  Store.prototype.ackMessages = function (this: Store, ...args: Parameters<Store["ackMessages"]>) {
    const res = ackMessages.apply(this, args);
    trace.push(`ackMessages(${args[0].join(",")};${args[1].join(",")}) ${res.ok ? "ok" : "err"}`);
    return res;
  };
  restores.push(() => {
    Store.prototype.addMessage = addMessage;
    Store.prototype.ackMessages = ackMessages;
  });

  const clock = new FakeClock(5_000);
  const sleep = clock.sleep.bind(clock);
  clock.sleep = (ms: number) => {
    trace.push(`sleep(${ms})`);
    return sleep(ms);
  };

  const delivered: { to: string; unread: boolean }[] = [];
  const spy: Spy = async (_deps, command, to) => {
    trace.push(`deliverTo(${command},${to})`);
    delivered.push({ to, unread: messages().every((m) => m.acked_at === null) });
  };
  const rowsOf = <T>(f: (s: Store) => T): T => {
    const s = Store.open(dbPath, new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return f(s.value);
    } finally {
      s.value.close();
    }
  };
  const messages = () =>
    rowsOf((s) =>
      s.messagesOf(
        s
          .listSessions()
          .map((r) => r.name)
          .concat(["owner", "eng:A-1", "eng:A-2", "eng:Z-9", "em", A1, A2, OLD, VM]),
      ),
    );

  async function cli(
    argv: readonly string[],
    deliverTo: Spy = spy,
    env: Record<string, string> = {},
  ) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...env },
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
    };
    // A base without the change has no such export: fail by assertion, not at load.
    const tellWith = tellModule.tellCommandWith;
    expect(tellWith).toBeDefined();
    const [verb, ...rest] = argv;
    const code = verb === "tell" ? await tellWith(deliverTo)(rest, deps) : await main(argv, deps);
    return { code, out, err: errText };
  }
  return {
    runner,
    transport,
    worker,
    trace,
    delivered,
    messages,
    addCalls,
    cli,
    pointers: () => rowsOf((s) => s.eventsOfKind("message.pointer-pushed")),
  };
}

/** What a push types: a pointer to the message, never its text. */
const pointer = (id = 1) => `devd: new message ${id} from owner; run devd inbox`;
const typedTrace = (text: string, to: string, id = 1) => [
  `addMessage(message,owner,${to},${text}) -> ${id}`,
  "pane(40,styled)",
  `sendKeys(${JSON.stringify({ text: pointer(id) })})`,
  "pane(40,styled)",
  "sleep(100)",
  "pane(40,styled)",
  "pane(40,styled)",
  `sendKeys("Enter")`,
  "sleep(100)",
  "pane(40,styled)",
];
const refusedTrace = (text: string, to: string, ...reads: string[]) => [
  `addMessage(message,owner,${to},${text}) -> 1`,
  ...reads,
  `deliverTo(tell,${to})`,
];
const TYPED = { code: 0, out: "typed\n", err: "" };
const refused = (reason: string) => ({ code: 1, out: `not typed: ${reason}; queued\n`, err: "" });

describe("devd tell --pane: typing", () => {
  test.each([true, null])(
    "an accepting prompt receives a pointer despite process state %s",
    async (state) => {
      const s = setup([row({})], { [A1]: box.waitingAbove("✻ Done · 1 shell still running") });
      s.runner.activities.set(A1, reading(state));
      expect(await s.cli(["tell", "eng:A-1", "Read the pending request", "--pane"])).toEqual(TYPED);
      expect(s.trace).not.toContain("activity");
      expect(s.messages()[0]?.acked_at).toBeNull();
      expect(s.pointers()).toHaveLength(1);
    },
  );

  test("a submitted pointer leaves its full message in the recipient inbox until explicit ack", async () => {
    const s = setup([row({})]);
    const body = "Cap now 12; continue the current review, full verification and ship.";
    expect(await s.cli(["tell", "eng:A-1", body, "--pane"])).toEqual(TYPED);
    const inbox = await s.cli(["inbox", "--json", "--peek"], undefined, {
      DEVD_SESSION_ID: A1,
      DEVD_SESSION_SECRET: "test-secret",
    });
    expect({ code: inbox.code, err: inbox.err }).toEqual({ code: 0, err: "" });
    const messages = JSON.parse(inbox.out).messages;
    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBe(1);
    expect(messages[0].text).toBe(body);
    expect(s.pointers().map((e) => e.data.message)).toEqual([1]);
    expect(s.messages()[0]?.acked_at).toBeNull();
    expect(
      await s.cli(["ack", "1"], undefined, {
        DEVD_SESSION_ID: A1,
        DEVD_SESSION_SECRET: "test-secret",
      }),
    ).toEqual({ code: 0, out: "acked 1\n", err: "" });
    expect(
      JSON.parse(
        (
          await s.cli(["inbox", "--json", "--peek"], undefined, {
            DEVD_SESSION_ID: A1,
            DEVD_SESSION_SECRET: "test-secret",
          })
        ).out,
      ).messages,
    ).toEqual([]);
  });

  test("types the trimmed pointer, keeps the body unread and never delivers", async () => {
    const s = setup([row({})]);
    expect(await s.cli(["tell", "eng:A-1", "  run it ", "--pane"])).toEqual(TYPED);
    expect(s.trace).toEqual(typedTrace("run it", "eng:A-1"));
    expect(s.messages().map((m) => [m.text, m.acked_at !== null])).toEqual([["run it", false]]);
    expect(s.delivered).toEqual([]);
  });

  test("text after -- is text", async () => {
    const s = setup([row({})]);
    expect(await s.cli(["tell", "eng:A-1", "--pane", "--", "--pane"])).toEqual(TYPED);
    expect(s.trace).toEqual(typedTrace("--pane", "eng:A-1"));
  });

  test("without --pane nothing changes: queued, delivered, no runner call", async () => {
    const s = setup([row({})]);
    expect(await s.cli(["tell", "eng:A-1", "a\tb"])).toEqual({
      code: 0,
      out: "queued 1\n",
      err: "",
    });
    expect(s.trace).toEqual(["addMessage(message,owner,eng:A-1,a\tb) -> 1"]);
    expect(s.messages()[0]?.acked_at).toBeNull();
  });
});

describe("devd tell --pane: targets", () => {
  const two = [
    gone({ session_id: OLD, name: "eng:A-1", started_at: 500 }),
    row({}),
    row({ session_id: A2, name: "eng:A-2", card_id: "A-2" }),
  ];

  test("by name: only the live session of that name gets keys; an older message stays unread", async () => {
    const s = setup(two, { [A1]: P, [A2]: P });
    // An older, unread message to the same address.
    const before = await s.cli(["tell", "eng:A-1", "old"]);
    expect(before.code).toBe(0);
    s.trace.length = 0;
    s.runner.bySession.length = 0;
    expect(await s.cli(["tell", "eng:A-1", "new", "--pane"])).toEqual(TYPED);
    expect(s.trace).toEqual(typedTrace("new", "eng:A-1", 2));
    expect(new Set(s.runner.bySession.map(([id]) => id))).toEqual(new Set([A1]));
    const byText = Object.fromEntries(s.messages().map((m) => [m.text, m.acked_at !== null]));
    expect(byText).toEqual({ old: false, new: false });
    expect(s.delivered).toHaveLength(0); // the plain tell remains queued until recovery runs
  });

  test("by session id: the row's to_addr is the id", async () => {
    const s = setup(two, { [A1]: P, [A2]: P });
    expect(await s.cli(["tell", A1, "hi", "--pane"])).toEqual(TYPED);
    expect(s.trace).toEqual(typedTrace("hi", A1));
    expect(new Set(s.runner.bySession.map(([id]) => id))).toEqual(new Set([A1]));
    expect(s.messages()[0]?.to_addr).toBe(A1);
  });

  test("a name equal to another row's session id: the id match gets the keys", async () => {
    const rows = [row({}), row({ session_id: A2, name: A1, card_id: "A-2" })];
    const s = setup(rows, { [A1]: P, [A2]: P });
    expect(await s.cli(["tell", A1, "hi", "--pane"])).toEqual(TYPED);
    expect(s.trace).toEqual(typedTrace("hi", A1));
    expect(new Set(s.runner.bySession.map(([id]) => id))).toEqual(new Set([A1]));
    expect(s.messages().map((m) => m.acked_at !== null)).toEqual([false]);
    expect(s.delivered).toEqual([]);
  });

  test("the id-matched row decides the refusal and the other row gets no call", async () => {
    const rows = [row({}), row({ session_id: A2, name: A1, card_id: "A-2" })];
    const s = setup(rows, { [A1]: DRAFT, [A2]: P });
    expect(await s.cli(["tell", A1, "hi", "--pane"])).toEqual(refused("prompt holds a draft"));
    expect(s.trace).toEqual(refusedTrace("hi", A1, "pane(40,styled)"));
    expect(s.runner.bySession).toEqual([[A1, "pane(40,styled)"]]);
  });

  test("a gone row's session id wins over a live row's name: no live session", async () => {
    const rows = [gone({ session_id: OLD, name: "eng:A-9" }), row({ name: OLD, card_id: "A-2" })];
    const s = setup(rows, { [A1]: P });
    expect(await s.cli(["tell", OLD, "hi", "--pane"])).toEqual(refused("no live session"));
    expect(s.trace).toEqual(refusedTrace("hi", OLD));
  });

  test("a live row's session id wins over a gone row's name", async () => {
    const rows = [gone({ session_id: OLD, name: A1 }), row({})];
    const s = setup(rows, { [A1]: P });
    expect(await s.cli(["tell", A1, "hi", "--pane"])).toEqual(TYPED);
    expect(s.trace).toEqual(typedTrace("hi", A1));
    expect(s.runner.bySession.every(([id]) => id === A1)).toBe(true);
    expect(s.messages().map((m) => m.acked_at !== null)).toEqual([false]);
    expect(s.delivered).toEqual([]);
  });

  test("a row on a worker machine is reached through the worker, by name and by id", async () => {
    const rows = [row({ session_id: VM, name: "eng:A-1", machine: "vm" })];
    const s = setup(rows);
    let id = 0;
    for (const to of ["eng:A-1", VM]) {
      s.worker.length = 0;
      s.trace.length = 0;
      id += 1;
      expect(await s.cli(["tell", to, "hi", "--pane"])).toEqual(TYPED);
      expect(s.trace).toEqual([
        `addMessage(message,owner,${to},hi) -> ${id}`,
        "worker pane",
        "worker keys",
        "worker pane",
        "sleep(100)",
        "worker pane",
        "worker pane",
        "worker keys",
        "sleep(100)",
        "worker pane",
      ]);
      expect(s.worker).toEqual([
        { verb: "pane", machine: "vm", stdin: `{"session_id":"${VM}","lines":40,"styled":true}` },
        { verb: "keys", machine: "vm", stdin: `{"session_id":"${VM}","text":"${pointer(id)}"}` },
        { verb: "pane", machine: "vm", stdin: `{"session_id":"${VM}","lines":40,"styled":true}` },
        { verb: "pane", machine: "vm", stdin: `{"session_id":"${VM}","lines":40,"styled":true}` },
        { verb: "pane", machine: "vm", stdin: `{"session_id":"${VM}","lines":40,"styled":true}` },
        { verb: "keys", machine: "vm", stdin: `{"session_id":"${VM}","enter":true}` },
        { verb: "pane", machine: "vm", stdin: `{"session_id":"${VM}","lines":40,"styled":true}` },
      ]);
    }
    expect(s.messages().map((m) => m.acked_at !== null)).toEqual([false, false]);
    expect(s.delivered).toEqual([]);
    expect(s.runner.bySession).toEqual([]);
  });
});

describe("devd tell --pane: address refusals", () => {
  const cases: [string, NewSession[], string][] = [
    ["owner", [row({ session_id: "owner" }), row({ session_id: A2, name: "owner" })], "owner"],
    ["em", [row({ session_id: "em" }), row({ session_id: A2, name: "em" })], "em"],
    ["a card with no row", [row({})], "eng:Z-9"],
    ["a gone row named so", [gone({})], "eng:A-1"],
    ["the session id of a gone row", [gone({})], A1],
  ];
  test.each(cases)("%s is refused with no live session", async (_what, rows, to) => {
    const s = setup(rows, {});
    const text = to === "owner" ? "BLOCKED hi" : "hi";
    expect(await s.cli(["tell", to, text, "--pane"])).toEqual(refused("no live session"));
    expect(s.trace).toEqual(refusedTrace(text, to));
    expect(s.delivered).toEqual([{ to, unread: true }]);
    expect(s.messages().every((m) => m.acked_at === null)).toBe(true);
  });
});

describe("devd tell --pane: state refusals", () => {
  type Case = [string, (r: TellRunner) => void, string, string[]];
  const cases: Case[] = [
    [
      "pane gone",
      (r) => r.panes.set(A1, err(paneFailed(true))),
      "pane: could not read the session's terminal: no such pane",
      ["pane(40,styled)"],
    ],
    [
      "pane failed",
      (r) => r.panes.set(A1, err(paneFailed())),
      "pane: could not read the session's terminal: no such pane",
      ["pane(40,styled)"],
    ],
    [
      "a busy pane",
      (r) => r.panes.set(A1, ok(SPINNER)),
      "pane shows no empty prompt",
      ["pane(40,styled)"],
    ],
    ["a draft", (r) => r.panes.set(A1, ok(DRAFT)), "prompt holds a draft", ["pane(40,styled)"]],
    [
      "a dialog",
      (r) => r.panes.set(A1, ok(DIALOG)),
      "pane shows no empty prompt",
      ["pane(40,styled)"],
    ],
  ];
  test.each(cases)("%s", async (_what, arrange, reason, reads) => {
    const s = setup([row({})], { [A1]: P });
    arrange(s.runner);
    expect(await s.cli(["tell", "eng:A-1", "hi", "--pane"])).toEqual(refused(reason));
    expect(s.trace).toEqual(refusedTrace("hi", "eng:A-1", ...reads));
    expect(s.delivered).toEqual([{ to: "eng:A-1", unread: true }]);
  });

  test("the real deliver resumes a gone session once, with the new row unread", async () => {
    const s = setup([gone({ cwd: tempDir() })], {});
    const calls: string[][] = [];
    const unreadAtResume: boolean[] = [];
    s.runner.onResume = () => unreadAtResume.push(s.messages().every((m) => m.acked_at === null));
    const wrapper: Spy = async (deps, command, to) => {
      calls.push([command, to]);
      await tellModule.deliver(deps, command, to);
    };
    expect(await s.cli(["tell", "eng:A-1", "run it", "--pane"], wrapper)).toEqual(
      refused("no live session"),
    );
    expect(calls).toEqual([["tell", "eng:A-1"]]);
    expect(s.trace).toEqual(["addMessage(message,owner,eng:A-1,run it) -> 1", "resume"]);
    expect(unreadAtResume).toEqual([true]);
    expect(s.messages()[0]?.acked_at).toBeNull();
  });
});

describe("devd tell --pane: text and parser", () => {
  test.each(["", "   "])("%p fails Pair as it does without --pane", async (text) => {
    const s = setup([row({})]);
    const plain = await s.cli(["tell", "eng:A-1", text]);
    const pane = await s.cli(["tell", "eng:A-1", text, "--pane"]);
    expect(pane.code).toBe(2);
    expect(pane.out).toBe("");
    expect(pane.err).toBe(plain.err);
    expect(s.trace).toEqual([]);
  });

  test.each(["\nab", "ab\n", "a\u001bb", "ab\t", "a\u007fb", "a\ud800b"])(
    "%p is refused before anything is stored",
    async (text) => {
      const s = setup([row({})]);
      expect(await s.cli(["tell", "eng:A-1", text, "--pane"])).toEqual({
        code: 2,
        out: "",
        err: `${TEXT_ERROR}${TELL_USAGE}`,
      });
      expect(s.trace).toEqual([]);
    },
  );

  test("an invalid address with valid text is a plain refusal", async () => {
    const s = setup([row({})]);
    expect(await s.cli(["tell", "eng:bad", "--pane", "ok"])).toEqual({
      code: 1,
      out: "refused eng:bad does not name a card\n",
      err: `devd tell: refused eng:bad does not name a card: send to em, tl, tl:<project>, eng:<card>, owner, lead (EM only) or a known session id\n`,
    });
    expect(s.trace).toEqual([]);
  });

  test("an invalid address with bad text is the text error", async () => {
    const s = setup([row({})]);
    expect(await s.cli(["tell", "eng:bad", "--pane", "a\nb"])).toEqual({
      code: 2,
      out: "",
      err: `${TEXT_ERROR}${TELL_USAGE}`,
    });
    expect(s.trace).toEqual([]);
  });

  test("ask does not take --pane", async () => {
    const s = setup([row({})]);
    const r = await s.cli(["ask", "x", "y", "--pane"]);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    const lines = r.err.split("\n");
    expect(lines[0]).toStartWith("devd ask: ");
    expect(lines[0]).toContain("--pane");
    expect(r.err.slice(r.err.indexOf("\n") + 1)).toBe(ASK_USAGE);
    expect(s.trace).toEqual([]);
  });

  test("tell with no arguments prints the new usage", async () => {
    const s = setup([row({})]);
    const r = await s.cli(["tell"]);
    expect(r.code).toBe(2);
    expect(r.err.slice(r.err.indexOf("\n") + 1)).toBe(TELL_USAGE);
  });
});

describe("devd tell --pane: a dim suggestion and a draft", () => {
  test.each([
    ["EMPTY", box.EMPTY],
    ["DIM_WORDS", box.DIM_WORDS],
    ["DIM_RUN", box.DIM_RUN],
  ])("%s: pointer submitted, message remains unread", async (_n, pane) => {
    const s = setup([row({})], { [A1]: [pane, ...Array(3).fill(box.boxOf(pointer())), box.EMPTY] });
    expect(await s.cli(["tell", "eng:A-1", "run it", "--pane"])).toEqual(TYPED);
    expect(s.trace).toEqual(typedTrace("run it", "eng:A-1"));
    expect(s.messages().map((m) => m.acked_at !== null)).toEqual([false]);
  });

  test.each([
    ["TYPED", box.TYPED],
    ["MIXED", box.MIXED],
    ["COLOUR", box.COLOUR],
  ])("%s: a draft, no key, one row delivered unacked", async (_n, pane) => {
    const s = setup([row({})], { [A1]: pane });
    expect(await s.cli(["tell", "eng:A-1", "run it", "--pane"])).toEqual(
      refused("prompt holds a draft"),
    );
    expect(s.trace).toEqual(refusedTrace("run it", "eng:A-1", "pane(40,styled)"));
    expect(s.messages()).toHaveLength(1);
    expect(s.messages()[0]?.acked_at).toBeNull();
    expect(s.delivered).toEqual([{ to: "eng:A-1", unread: true }]);
  });

  test.each([
    ["SPINNER", box.SPINNER],
    ["DIALOG", box.DIALOG],
  ])("%s: no empty prompt, no key", async (_n, pane) => {
    const s = setup([row({})], { [A1]: pane });
    expect(await s.cli(["tell", "eng:A-1", "run it", "--pane"])).toEqual(
      refused("pane shows no empty prompt"),
    );
    expect(s.trace).toEqual(refusedTrace("run it", "eng:A-1", "pane(40,styled)"));
  });
});

describe("devd tell --pane: a running turn", () => {
  test.each([
    ["STREAMING", box.STREAMING],
    ["BYPASS_BUSY", box.BYPASS_BUSY],
    ["ESC_UPPER", box.ESC_UPPER],
  ])("%s: session is busy, no key, unacked, delivered once", async (_n, pane) => {
    const s = setup([row({})], { [A1]: pane });
    expect(await s.cli(["tell", "eng:A-1", "run it", "--pane"])).toEqual(
      refused("session is busy"),
    );
    expect(s.trace).toEqual(refusedTrace("run it", "eng:A-1", "pane(40,styled)"));
    expect(s.messages()[0]?.acked_at).toBeNull();
    expect(s.delivered).toEqual([{ to: "eng:A-1", unread: true }]);
  });

  test("IDLE_DONE is an empty prompt: typed", async () => {
    const s = setup([row({})], {
      [A1]: [box.IDLE_DONE, ...Array(3).fill(box.boxOf(pointer())), box.IDLE_DONE],
    });
    expect(await s.cli(["tell", "eng:A-1", "run it", "--pane"])).toEqual(TYPED);
  });

  test.each([
    [
      "a dim suggestion around the text",
      box.boxOf("\x1b[2m>\x1b[0m devd: new message 1 from owner; run devd inbox \x1b[2mnow\x1b[0m"),
    ],
    [
      "the text wrapped over two box lines",
      ["", box.RULE, "❯ devd: new message 1 from owner;", "run devd inbox", box.RULE].join("\n"),
    ],
  ])("%s: the pre-Enter read is exact; one Enter, then the confirm reads", async (_n, held) => {
    const s = setup([row({})], { [A1]: [box.EMPTY, ...Array(3).fill(held), box.EMPTY] });
    expect(await s.cli(["tell", "eng:A-1", "run it", "--pane"])).toEqual(TYPED);
    expect(s.trace).toEqual(typedTrace("run it", "eng:A-1"));
  });
});

describe("devd tell --pane: the text must leave the prompt", () => {
  const HELD = box.boxOf(pointer());
  const CUT = ["❯ devd: new message 1 from owner; run devd inbox", box.RULE].join("\n");
  const enters = (s: ReturnType<typeof setup>) => s.trace.filter((t) => t === 'sendKeys("Enter")');
  const go = (s: ReturnType<typeof setup>) => s.cli(["tell", "eng:A-1", "run it", "--pane"]);
  const unacked = (s: ReturnType<typeof setup>) => s.messages()[0]?.acked_at === null;
  const submitFailed =
    "submit failed: the prompt still holds the text after two Enter presses; the text may be in the input box; read the pane before you retry\n";
  const confirmFailed = (d: string) =>
    `confirm failed: ${d}; the text may be in the input box; read the pane before you retry\n`;

  test("a slow redraw: the second read shows it left, one Enter", async () => {
    const s = setup([row({})], { [A1]: [box.EMPTY, ...Array(4).fill(HELD), box.EMPTY] });
    expect(await go(s)).toEqual(TYPED);
    expect(enters(s)).toHaveLength(1);
    expect(unacked(s)).toBe(true);
  });

  test("three held reads, then the second round shows it left: two Enter presses", async () => {
    const s = setup([row({})], { [A1]: [box.EMPTY, ...Array(34).fill(HELD), box.EMPTY] });
    expect(await go(s)).toEqual(TYPED);
    expect(enters(s)).toHaveLength(2);
    expect(unacked(s)).toBe(true);
  });

  test("a retained input of two lines holds: a second Enter, then it left", async () => {
    const two = [
      "",
      box.RULE,
      "❯ devd: new message 1 from owner;",
      "run devd inbox",
      box.RULE,
    ].join("\n");
    const s = setup([row({})], {
      [A1]: [box.EMPTY, ...Array(3).fill(HELD), ...Array(30).fill(two), HELD, box.EMPTY],
    });
    expect(await go(s)).toEqual(TYPED);
    expect(enters(s)).toHaveLength(2);
  });

  test("six held reads: submit fails, unacked, not delivered", async () => {
    const s = setup([row({})], { [A1]: [box.EMPTY, HELD] });
    expect(await go(s)).toEqual({ code: 1, out: "", err: submitFailed });
    expect(enters(s)).toHaveLength(2);
    expect(unacked(s)).toBe(true);
    expect(s.trace.some((t) => t.startsWith("ackMessages"))).toBe(false);
    expect(s.delivered).toEqual([]);
  });

  test.each([
    ["a dim suggestion with the text", box.boxOf(`\x1b[2m${pointer()}\x1b[0m`)],
    ["an empty box", box.EMPTY],
  ])("%s counts as left", async (_n, pane) => {
    const s = setup([row({})], { [A1]: [box.EMPTY, ...Array(3).fill(HELD), pane] });
    expect(await go(s)).toEqual(TYPED);
    expect(enters(s)).toHaveLength(1);
  });

  test.each([
    ["a dialog", box.DIALOG],
    ["a cut top rule", CUT],
    ["no box", "nothing here"],
  ])("%s is unknown: confirm fails after one Enter", async (_n, pane) => {
    const s = setup([row({})], { [A1]: [box.EMPTY, ...Array(3).fill(HELD), pane] });
    expect(await go(s)).toEqual({
      code: 1,
      out: "",
      err: confirmFailed("the prompt box is not in the capture"),
    });
    expect(enters(s)).toHaveLength(1);
    expect(unacked(s)).toBe(true);
    expect(s.delivered).toEqual([]);
  });

  test("held and unknown reads mixed: confirm fails with no second Enter", async () => {
    const s = setup([row({})], { [A1]: [box.EMPTY, ...Array(4).fill(HELD), "nothing here", HELD] });
    expect((await go(s)).err).toBe(confirmFailed("the prompt box is not in the capture"));
    expect(enters(s)).toHaveLength(1);
  });

  test("399 characters are accepted; 400 and 401 are refused before storing", async () => {
    const s = setup([row({})], {
      [A1]: [box.EMPTY, ...Array(3).fill(box.boxOf(pointer())), box.EMPTY],
    });
    expect((await s.cli(["tell", "eng:A-1", "a".repeat(399), "--pane"])).code).toBe(0);
    for (const n of [400, 401]) {
      const t = setup([row({})]);
      const r = await t.cli(["tell", "eng:A-1", "a".repeat(n), "--pane"]);
      expect(r).toEqual({
        code: 2,
        out: "",
        err: `devd tell: --pane text must be at most 399 characters\n${TELL_USAGE}`,
      });
      expect(t.trace).toEqual([]);
    }
  });
});
