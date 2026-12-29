import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { tellCommandWith } from "../../../src/cli/messages.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type {
  PaneReading,
  SessionError,
  SessionRef,
  SessionRunner,
} from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import * as box from "../../helpers/pane-fixtures.ts";
import { tempDir } from "../../helpers/tmp.ts";

const A1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RULE = "─".repeat(40);
const PROMPT = ["", RULE, "❯ ", RULE].join("\n");
/** What a push types: a pointer to message 1 from the owner, never the text. */
const PTR = "devd: new message 1 from owner; run devd inbox";
const frame = (inner: string) => ["", RULE, inner, RULE].join("\n");
const HELD = ["", RULE, `❯ ${PTR}`, RULE].join("\n");
const TAIL = "; the text may be in the input box; read the pane before you retry\n";
const KEYS_FAILED = "could not type into the session's terminal: ";
const REF: SessionRef = { sessionId: A1, name: "eng:A-1", runtime: "claude", handle: "h" };

type Keys = { readonly text: string } | "Enter" | "Escape" | "Down" | "Up";
type Call = readonly unknown[];

const restores: (() => void)[] = [];
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
});

/** A runner that records pane, activity and sendKeys; a `sendKeys` result and a hook per call. */
function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5", machines: { hq: { slots: 4 } } }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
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
  });
  opened.value.close();

  const trace: Call[] = [];
  const sendKeys: {
    result: (keys: Keys) => Result<void, SessionError>;
    onText: () => void;
  } = { result: () => ok(undefined), onText: () => {} };
  /** The reply to the n-th read; the first read is the check before typing. */
  let pending = false;
  const panes: { reply: (n: number) => Result<string, SessionError> } = {
    reply: () => ok(pending ? HELD : PROMPT),
  };
  let reads = 0;
  const unexpected = async (): Promise<never> => {
    throw new Error("tell --pane makes no other runner call");
  };
  const runner: SessionRunner = {
    async pane(ref, lines, opts) {
      trace.push(["pane", ref, lines, opts]);
      return panes.reply(reads++);
    },
    async activity(ref): Promise<Result<PaneReading, SessionError>> {
      trace.push(["activity", ref]);
      return ok({ quiet_s: 0, tool_running: false });
    },
    async sendKeys(ref, keys) {
      trace.push(["sendKeys", ref, keys]);
      pending = keys !== "Enter" && keys !== "Escape";
      if (keys !== "Enter") sendKeys.onText();
      return sendKeys.result(keys);
    },
    resume: unexpected,
    stop: unexpected,
    status: unexpected,
    start: unexpected,
    usage: unexpected,
    buckets: unexpected,
    idle: unexpected,
    machineSessions: unexpected,
    outsideWork: unexpected,
    detach: unexpected,
    once: unexpected,
  };

  // The wrapper records, then calls whatever `ack.delegate` is at that moment.
  const ack: { delegate: Store["ackMessages"] } = { delegate: Store.prototype.ackMessages };
  const original = Store.prototype.ackMessages;
  ack.delegate = original;
  Store.prototype.ackMessages = function (this: Store, ...args: Parameters<Store["ackMessages"]>) {
    trace.push(["ackMessages", args[0], args[1]]);
    return ack.delegate.apply(this, args);
  };
  restores.push(() => {
    Store.prototype.ackMessages = original;
  });

  const clock = new FakeClock(5_000);
  const fakeSleep = clock.sleep.bind(clock);
  const sleep: { impl: (ms: number) => Promise<void> } = { impl: fakeSleep };
  clock.sleep = (ms: number) => {
    trace.push(["sleep", ms]);
    return sleep.impl(ms);
  };

  let delivered = 0;
  const deliverTo = async () => {
    delivered++;
  };

  /** Runs SQL on a second connection to the same database. */
  const second = (sql: string) => {
    const db = new Database(dbPath);
    try {
      db.run(sql);
    } finally {
      db.close();
    }
  };
  const rowById = (id: number) => {
    const s = Store.open(dbPath, new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return s.value.getMessage(id);
    } finally {
      s.value.close();
    }
  };

  async function tell(text = "run it") {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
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
      runner: () => runner,
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
    };
    // A throw is part of the result, so a base that lets it esc fails by assertion.
    const code = await tellCommandWith(deliverTo)(["eng:A-1", text, "--pane"], deps).catch(
      (e: unknown) => {
        errText += `threw: ${e instanceof Error ? e.message : String(e)}\n`;
        return -1;
      },
    );
    return { code, out, err: errText };
  }
  return { trace, sendKeys, panes, ack, sleep, second, rowById, tell, delivered: () => delivered };
}

const id = 1;
const STYLED = { styled: true };
const readSteps: Call[] = [["pane", REF, 40, STYLED]];
const typed: Call = ["sendKeys", REF, { text: PTR }];
const confirm: Call = ["pane", REF, 40, STYLED];
const slept: Call = ["sleep", 100];
const entered: Call = ["sendKeys", REF, "Enter"];
const keysFailed = (detail: string) => err<SessionError>({ kind: "keys-failed", detail });

describe("devd tell --pane: a step fails after typing starts", () => {
  test("the success trace is the one the failures are cut from", async () => {
    const s = setup();
    expect(await s.tell()).toEqual({ code: 0, out: "typed\n", err: "" });
    expect(s.trace).toEqual([
      ...readSteps,
      typed,
      confirm,
      slept,
      confirm,
      confirm,
      entered,
      slept,
      confirm,
    ]);
    expect(s.rowById(id)?.acked_at).toBeNull();
    expect(s.delivered()).toBe(0);
  });

  test("text fails: row unread, no ack, no Enter", async () => {
    const s = setup();
    s.sendKeys.result = () => keysFailed("t-err");
    expect(await s.tell()).toEqual({
      code: 1,
      out: "",
      err: `text failed: ${KEYS_FAILED}t-err${TAIL}`,
    });
    // One more pane read: it shows whether the typed line is in the box, for the hash row.
    expect(s.trace).toEqual([...readSteps, typed, confirm]);
    expect(s.rowById(id)?.acked_at).toBeNull();
    expect(s.delivered()).toBe(0);
  });

  test("successful pointer delivery never invokes consumer acknowledgement", async () => {
    const s = setup();
    s.ack.delegate = () => {
      throw new Error("consumer ack must not run");
    };
    expect(await s.tell()).toEqual({ code: 0, out: "typed\n", err: "" });
    expect(s.rowById(id)?.acked_at).toBeNull();
    expect(s.trace.some((c) => c[0] === "ackMessages")).toBe(false);
  });

  test("a failed pointer record leaves the body unread and reports the failure", async () => {
    const s = setup();
    const append = Store.prototype.appendEvent;
    Store.prototype.appendEvent = function (...args) {
      if (args[0] === "message.pointer-pushed") throw new Error("db locked");
      return append.apply(this, args);
    };
    restores.push(() => {
      Store.prototype.appendEvent = append;
    });
    expect(await s.tell()).toEqual({ code: 1, out: "", err: `record failed: db locked${TAIL}` });
    expect(s.rowById(id)?.acked_at).toBeNull();
    expect(s.trace.some((c) => c[0] === "ackMessages")).toBe(false);
    expect(enters(s)).toBe(1);
  });

  test("wait fails: only the typed pointer is removed, nothing acked, the next push works", async () => {
    const s = setup();
    s.sleep.impl = () => Promise.reject(new Error("clock stopped"));
    expect(await s.tell()).toEqual({
      code: 1,
      out: "",
      err: `wait failed: clock stopped${TAIL}`,
    });
    const esc: Call = ["sendKeys", REF, "Escape"];
    const read: Call = ["pane", REF, 40, { styled: true }];
    // The box held exactly the pointer, so two Escape presses and no other key went in.
    expect(s.trace).toEqual([...readSteps, typed, read, slept, read, esc, esc]);
    expect(s.rowById(id)?.acked_at).toBeNull();
    expect(s.delivered()).toBe(0);
    // The box is empty again: the next push is not refused as a draft.
    s.sleep.impl = async () => {};
    const held2 = frame(`❯ ${PTR.replace("message 1", "message 2")}`);
    const base = s.trace.filter((c) => c[0] === "pane").length;
    s.panes.reply = (n) => ok(n > base && n <= base + 3 ? held2 : PROMPT);
    expect(await s.tell("run it again")).toMatchObject({ code: 0, out: "typed\n" });
  });

  test("wait fails while the box holds more than the pointer: no key is sent", async () => {
    const s = setup();
    s.sleep.impl = () => Promise.reject(new Error("clock stopped"));
    s.panes.reply = (n) => ok(n === 0 ? PROMPT : frame(`❯ ${PTR} and a draft`));
    expect((await s.tell()).err).toBe(`wait failed: clock stopped${TAIL}`);
    expect(s.trace.some((c) => c[2] === "Escape")).toBe(false);
  });

  test("Enter fails: row unread, a line break in the detail becomes a space", async () => {
    const s = setup();
    s.sendKeys.result = (keys) => (keys === "Enter" ? keysFailed("x\ny") : ok(undefined));
    expect(await s.tell()).toEqual({
      code: 1,
      out: "",
      err: `enter failed: ${KEYS_FAILED}x y${TAIL}`,
    });
    expect(s.trace).toEqual([...readSteps, typed, confirm, slept, confirm, confirm, entered]);
    expect(s.rowById(id)?.acked_at).toBeNull();
    expect(s.delivered()).toBe(0);
  });

  const enters = (s: ReturnType<typeof setup>) => s.trace.filter((c) => c[2] === "Enter").length;

  test("every read holds the text: submit fails after two Enter presses", async () => {
    const s = setup();
    s.panes.reply = (n) => ok(n === 0 ? PROMPT : HELD);
    expect(await s.tell()).toEqual({
      code: 1,
      out: "",
      err: `submit failed: ${"the prompt still holds the text after two Enter presses"}${TAIL}`,
    });
    expect(enters(s)).toBe(2);
    // The check before typing, 2 wait reads, then per Enter 1 check and 30 confirm reads.
    expect(s.trace.filter((c) => c[0] === "pane")).toHaveLength(65);
    expect(s.trace.some((c) => c[0] === "ackMessages")).toBe(false);
    expect(s.rowById(id)?.acked_at).toBeNull();
    expect(s.delivered()).toBe(0);
  });

  test("a read error after the first Enter: confirm fails, one Enter", async () => {
    const s = setup();
    s.panes.reply = (n) =>
      n <= 3 ? ok(n === 0 ? PROMPT : HELD) : err({ kind: "pane-failed", detail: "tmux gone" });
    expect(await s.tell()).toEqual({
      code: 1,
      out: "",
      err: `confirm failed: could not read the session's terminal: tmux gone${TAIL}`,
    });
    expect(enters(s)).toBe(1);
    expect(s.rowById(id)?.acked_at).toBeNull();
    expect(s.delivered()).toBe(0);
  });

  test("the second Enter fails: enter fails, row unread", async () => {
    const s = setup();
    s.panes.reply = (n) => ok(n === 0 ? PROMPT : HELD);
    let presses = 0;
    s.sendKeys.result = (keys) =>
      keys === "Enter" && ++presses === 2 ? keysFailed("e2") : ok(undefined);
    expect(await s.tell()).toEqual({
      code: 1,
      out: "",
      err: `enter failed: ${KEYS_FAILED}e2${TAIL}`,
    });
    expect(enters(s)).toBe(2);
    expect(s.rowById(id)?.acked_at).toBeNull();
    expect(s.delivered()).toBe(0);
  });

  test("a read error after the second Enter: confirm fails, two Enter presses", async () => {
    const s = setup();
    s.panes.reply = (n) =>
      n <= 34 ? ok(n === 0 ? PROMPT : HELD) : err({ kind: "pane-failed", detail: "tmux gone" });
    const r = await s.tell();
    expect(r.err).toBe(`confirm failed: could not read the session's terminal: tmux gone${TAIL}`);
    expect(enters(s)).toBe(2);
    expect(s.rowById(id)?.acked_at).toBeNull();
    expect(s.delivered()).toBe(0);
  });
});

describe("devd tell --pane: the box is checked before every Enter", () => {
  const CHANGED = (d: string) => `changed failed: ${d}${TAIL}`;
  const CHANGE = "the prompt changed before Enter";
  const longBox = frame(`❯ ${PTR} but there is more`);
  const noEnterAfter = (s: ReturnType<typeof setup>) =>
    expect(s.trace.filter((c) => c[0] === "sendKeys" && c[2] === "Enter")).toHaveLength(0);

  test.each([
    ["the text plus X", HELD.replace(PTR, `${PTR}X`), CHANGE, "run it"],
    ["an empty box", PROMPT, CHANGE, "run it"],
    ["a longer text with the same start", longBox, CHANGE, "run it"],
    ["STREAMING", box.STREAMING, "the session became busy before Enter", "run it"],
  ])("%s before the first Enter: no Enter, unacked, not delivered", async (_n, pane, why, text) => {
    const s = setup();
    s.panes.reply = (n) => ok(n === 0 ? PROMPT : pane);
    expect(await s.tell(text)).toEqual({ code: 1, out: "", err: CHANGED(why) });
    noEnterAfter(s);
    // The check before typing, 11 wait reads in 1 s, the read before Enter, and one more to see
    // whether the box holds only the pointer: none does here.
    expect(s.trace.filter((c) => c[0] === "pane")).toHaveLength(14);
    expect(s.trace.some((c) => c[2] === "Escape")).toBe(false);
    expect(s.trace.some((c) => c[0] === "ackMessages")).toBe(false);
    expect(s.rowById(id)?.acked_at).toBeNull();
    expect(s.delivered()).toBe(0);
  });

  test("a failed pre-Enter read is confirm failed, no Enter", async () => {
    const s = setup();
    s.panes.reply = (n) =>
      n === 0 ? ok(PROMPT) : err({ kind: "pane-failed", detail: "tmux gone" });
    expect((await s.tell()).err).toBe(
      `confirm failed: could not read the session's terminal: tmux gone${TAIL}`,
    );
    noEnterAfter(s);
    expect(s.rowById(id)?.acked_at).toBeNull();
  });

  test.each([
    ["the text plus X", HELD.replace(PTR, `${PTR}X`), "run it"],
    ["a longer text with the same start", longBox, "run it"],
  ])("%s before the second Enter: one Enter in total", async (_n, changed, text) => {
    const s = setup();
    const held = frame(`❯ ${PTR}`);
    // read 0 is the check before typing, 1-2 the wait, 3 the first pre-Enter read, 4-33 the
    // confirm round, 34 the second pre-Enter read.
    s.panes.reply = (n) => ok(n === 0 ? PROMPT : n <= 33 ? held : changed);
    expect(await s.tell(text)).toEqual({ code: 1, out: "", err: CHANGED(CHANGE) });
    expect(s.trace.filter((c) => c[0] === "sendKeys" && c[2] === "Enter")).toHaveLength(1);
    expect(s.trace.some((c) => c[0] === "ackMessages")).toBe(false);
    expect(s.rowById(id)?.acked_at).toBeNull();
    expect(s.delivered()).toBe(0);
  });
});
