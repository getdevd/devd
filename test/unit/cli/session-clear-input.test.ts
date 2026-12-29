import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionError, SessionRunner } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import {
  BYPASS_BUSY,
  boxOf,
  DIALOG,
  EMPTY,
  ESC,
  RULE,
  SPINNER,
  TYPED,
} from "../../helpers/pane-fixtures.ts";
import { tempDir } from "../../helpers/tmp.ts";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DIM = boxOf(`${ESC}[2mTry "fix it"${ESC}[0m`);
const THREE = ["", RULE, "❯ one", "  two", "  three", RULE, "  footer"].join("\n");

const unexpected = async (): Promise<never> => {
  throw new Error("clear-input may only read a pane and send keys");
};

/** Answers `pane` and `sendKeys` only; any other call is a bug in the command. */
class ScriptRunner implements SessionRunner {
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
  status = unexpected;
  readonly queue: (string | "fail")[];
  readonly reads: number[];
  readonly keys: unknown[];
  readonly clock: FakeClock;
  readonly keysFail: boolean;
  constructor(
    queue: (string | "fail")[],
    reads: number[],
    keys: unknown[],
    clock: FakeClock,
    keysFail: boolean,
  ) {
    this.queue = queue;
    this.reads = reads;
    this.keys = keys;
    this.clock = clock;
    this.keysFail = keysFail;
  }
  async pane(): Promise<Result<string, SessionError>> {
    this.reads.push(this.clock.now());
    const next = this.queue.length > 1 ? this.queue.shift() : this.queue[0];
    return next === "fail" || next === undefined
      ? err({ kind: "pane-failed", detail: "tmux said no" })
      : ok(next);
  }
  async sendKeys(_r: unknown, k: unknown): Promise<Result<void, SessionError>> {
    if (this.keysFail) return err({ kind: "keys-failed", detail: "keys said no" });
    this.keys.push(k);
    return ok(undefined);
  }
}

type Script = { panes: (string | "fail")[]; keys?: "fail" };

function rig(script: Script, env: Record<string, string> = {}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5", machines: { hq: { slots: 4 } } }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const store = Store.open(dbPath, new FakeClock(1));
  if (!store.ok) throw new Error(store.error.kind);
  store.value.insertSession({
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
  });
  store.value.close();
  const keys: unknown[] = [];
  const reads: number[] = [];
  const clock = new FakeClock(5_000);
  const queue = [...script.panes];
  const runner = new ScriptRunner(queue, reads, keys, clock, script.keys === "fail");
  async function run(name = "eng:A-1") {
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
      runner: () => runner,
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
    };
    const code = await main(["session", "clear-input", name], deps);
    return { code, out, err: errText };
  }
  return { run, keys, reads, dbPath };
}

const eventsOf = (dbPath: string) => {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .query<{ kind: string; data: string }, []>(
        "SELECT kind, data FROM events WHERE kind LIKE 'session.input%'",
      )
      .all();
  } finally {
    db.close();
  }
};

describe("devd session clear-input", () => {
  test("clears a typed draft with two Escapes and records the length only", async () => {
    const r = rig({ panes: [TYPED, EMPTY] });
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(r.keys).toEqual(["Escape", "Escape"]);
    const ev = eventsOf(r.dbPath);
    expect(ev).toHaveLength(1);
    expect(ev[0]?.kind).toBe("session.input-cleared");
    expect(JSON.parse(ev[0]?.data ?? "{}")).toEqual({
      session: A,
      name: "eng:A-1",
      length: "hello typed text".length,
    });
    expect(ev[0]?.data).not.toContain("hello");
  });

  test("clears a three-line draft", async () => {
    const r = rig({ panes: [THREE, EMPTY] });
    expect((await r.run()).code).toBe(0);
    expect(r.keys).toEqual(["Escape", "Escape"]);
    expect(JSON.parse(eventsOf(r.dbPath)[0]?.data ?? "{}").length).toBe("one\ntwo\nthree".length);
  });

  test("records the length of a draft with repeated spaces as typed", async () => {
    const pane = ["", RULE, "❯ a  b", "  c   d", RULE, "  footer"].join("\n");
    const r = rig({ panes: [pane, EMPTY] });
    expect((await r.run()).code).toBe(0);
    expect(JSON.parse(eventsOf(r.dbPath)[0]?.data ?? "{}").length).toBe("a  b\nc   d".length);
  });

  test.each([
    ["a spinner", SPINNER],
    ["a running turn", BYPASS_BUSY.replace("❯ ", "❯ draft")],
    ["a dialog", DIALOG],
    ["no box", "just some text\nmore text"],
    ["a busy footer over a draft", `${TYPED}\n  esc to interrupt`],
  ])("refuses %s and sends no keys", async (_n, pane) => {
    const r = rig({ panes: [pane] });
    const res = await r.run();
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("refused");
    expect(res.err).not.toContain("capture");
    expect(r.keys).toEqual([]);
    expect(eventsOf(r.dbPath)).toEqual([]);
  });

  test.each([
    ["empty", EMPTY],
    ["a dim suggestion", DIM],
  ])("an already empty box (%s) gets no keys", async (_n, pane) => {
    const r = rig({ panes: [pane] });
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(res.out).toContain("already empty");
    expect(r.keys).toEqual([]);
    expect(eventsOf(r.dbPath)).toEqual([]);
  });

  test("reads up to 3 times, 200 ms apart, then reports the draft remains", async () => {
    const r = rig({ panes: [TYPED] });
    const res = await r.run();
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("draft remains");
    expect(r.keys).toEqual(["Escape", "Escape"]);
    // One read before the keys, then three after.
    expect(r.reads).toHaveLength(4);
    expect(r.reads.slice(1).map((t, i) => t - (r.reads[i] ?? 0))).toEqual([200, 200, 200]);
    expect(eventsOf(r.dbPath)).toEqual([]);
  });

  test("succeeds when the draft goes on the last read", async () => {
    const r = rig({ panes: [TYPED, TYPED, TYPED, EMPTY] });
    expect((await r.run()).code).toBe(0);
    expect(r.reads).toHaveLength(4);
  });

  test("an unreadable pane fails with its text", async () => {
    const r = rig({ panes: ["fail"] });
    const res = await r.run();
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("tmux said no");
    expect(r.keys).toEqual([]);
    expect(eventsOf(r.dbPath)).toEqual([]);
  });

  test("a pane that fails after the keys records no success", async () => {
    const r = rig({ panes: [TYPED, "fail"] });
    const res = await r.run();
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("tmux said no");
    expect(eventsOf(r.dbPath)).toEqual([]);
  });

  test("keys that cannot be sent fail with their text", async () => {
    const r = rig({ panes: [TYPED], keys: "fail" });
    const res = await r.run();
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("keys said no");
    expect(eventsOf(r.dbPath)).toEqual([]);
  });

  test("refuses the caller's own session", async () => {
    const r = rig({ panes: [TYPED] }, { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: A });
    const res = await r.run();
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("own session");
    expect(r.keys).toEqual([]);
    expect(r.reads).toEqual([]);
  });

  test("an unknown session fails with the name", async () => {
    const r = rig({ panes: [TYPED] });
    const res = await r.run("eng:nope-9");
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("eng:nope-9");
    expect(r.keys).toEqual([]);
  });
});
