import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionError, SessionRef, SessionRunner } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const T = '-n it\'s "a" $HOME `x` é ✓ 日本';

const ROW: NewSession = {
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
};

const unexpected = async (): Promise<never> => {
  throw new Error("devd worker keys may only send keys");
};

/** A runner that records `sendKeys` and fails it with `boom` when `fail` is set. */
class KeysRunner implements SessionRunner {
  readonly sent: { session: SessionRef; keys: { readonly text: string } | "Enter" }[] = [];
  fail = false;
  start = unexpected;
  stop = unexpected;
  resume = unexpected;
  status = unexpected;
  usage = unexpected;
  buckets = unexpected;
  idle = unexpected;
  readonly paneOpts: unknown[] = [];
  async pane(_s: SessionRef, _n: number, opts?: { readonly styled?: boolean }) {
    this.paneOpts.push(opts);
    return ok("text");
  }
  activity = unexpected;
  machineSessions = unexpected;
  outsideWork = unexpected;
  detach = unexpected;
  once = unexpected;

  async sendKeys(
    session: SessionRef,
    keys: { readonly text: string } | "Enter",
  ): Promise<Result<void, SessionError>> {
    this.sent.push({ session, keys });
    return this.fail ? err({ kind: "keys-failed", detail: "boom" }) : ok(undefined);
  }

  factory() {
    return () => this;
  }
}

const restores: (() => void)[] = [];
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
});

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5" }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession(ROW);
  opened.value.close();
  // The reference the handler must pass on, written from the row's literal fields.
  const ref: SessionRef = { sessionId: A, name: "eng:A-1", runtime: "claude", handle: "h" };

  const runner = new KeysRunner();
  const lookups: string[] = [];
  const original = Store.prototype.getSession;
  Store.prototype.getSession = function (this: Store, id: string) {
    lookups.push(id);
    return original.call(this, id);
  };
  restores.push(() => {
    Store.prototype.getSession = original;
  });

  async function keys(request: unknown, verb = "keys") {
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
      readStdin: async () => (typeof request === "string" ? request : JSON.stringify(request)),
    };
    const code = await main(["worker", verb], deps);
    return { code, out, err: errText };
  }
  return { runner, lookups, ref, keys, pane: (request: unknown) => keys(request, "pane") };
}

describe("devd worker keys: accepted requests", () => {
  test("text goes to the runner as it is, and the reply is ok", async () => {
    const s = setup();
    const r = await s.keys({ session_id: A, text: T });
    expect(r).toEqual({ code: 0, out: '{"result":"ok"}\n', err: "" });
    expect(s.runner.sent).toEqual([{ session: s.ref, keys: { text: T } }]);
  });

  test("enter sends the Enter key", async () => {
    const s = setup();
    const r = await s.keys({ session_id: A, enter: true });
    expect(r).toEqual({ code: 0, out: '{"result":"ok"}\n', err: "" });
    expect(s.runner.sent).toEqual([{ session: s.ref, keys: "Enter" }]);
  });

  test.each([
    ["text", { session_id: OTHER, text: T }],
    ["enter", { session_id: OTHER, enter: true }],
  ])("an unknown session (%s) is answered unknown and sends nothing", async (_what, req) => {
    const s = setup();
    const r = await s.keys(req);
    expect(r).toEqual({
      code: 0,
      out: `{"result":"unknown","session_id":"${OTHER}"}\n`,
      err: "",
    });
    expect(s.runner.sent).toEqual([]);
  });

  test("a runner error is a failed reply with its text and exit 1", async () => {
    const s = setup();
    s.runner.fail = true;
    const r = await s.keys({ session_id: A, text: T });
    expect(r).toEqual({
      code: 1,
      out: '{"result":"failed","reason":"could not type into the session\'s terminal: boom"}\n',
      err: "",
    });
    expect(s.runner.sent).toHaveLength(1);
  });
});

describe("devd worker keys: refusals", () => {
  const NOT_TYPABLE = '{"result":"failed","reason":"text not typable"}\n';

  test.each([
    ["a newline", A, "a\nb"],
    ["an escape", A, "\u001b[A"],
    ["an unpaired surrogate", A, "a\ud800b"],
    ["a newline for an unknown session", OTHER, "a\nb"],
  ])("text with %s is refused before any lookup", async (_what, id, text) => {
    const s = setup();
    const r = await s.keys({ session_id: id, text });
    expect(r).toEqual({ code: 1, out: NOT_TYPABLE, err: "" });
    expect(s.lookups).toEqual([]);
    expect(s.runner.sent).toEqual([]);
  });

  test.each([
    ["both text and enter", { session_id: A, text: "a", enter: true }],
    ["enter false", { session_id: A, enter: false }],
    ["enter as a string", { session_id: A, enter: "yes" }],
    ["text that is a number", { session_id: A, text: 123 }],
    ["only a session id", { session_id: A }],
    ["an extra key", { session_id: A, text: "a", extra: 1 }],
    ["a session id that is no UUID", { session_id: "eng:A-1", text: "a" }],
    ["a body that is not JSON", "not json"],
  ])("a request with %s is a usage error", async (_what, req) => {
    const s = setup();
    const r = await s.keys(req);
    expect(r.code).toBe(2);
    expect(r.err).toBe("");
    expect(r.out.endsWith("\n")).toBe(true);
    expect(r.out.slice(0, -1)).not.toContain("\n");
    const reply = JSON.parse(r.out);
    expect(reply.result).toBe("failed");
    expect(typeof reply.reason).toBe("string");
    expect(reply.reason).not.toBe("");
    expect(Object.keys(reply).sort()).toEqual(["reason", "result"]);
    expect(s.lookups).toEqual([]);
    expect(s.runner.sent).toEqual([]);
  });
});

describe("devd worker keys: no other key", () => {
  test("ctrl_u is still rejected", async () => {
    const s = setup();
    const r = await s.keys({ session_id: A, ctrl_u: true });
    expect(r.code).toBe(2);
    expect(s.runner.sent).toEqual([]);
  });
});

describe("devd worker pane: styled", () => {
  test.each([
    ["no styled", { session_id: A, lines: 40 }, undefined],
    ["styled false", { session_id: A, lines: 40, styled: false }, undefined],
    ["styled true", { session_id: A, lines: 40, styled: true }, { styled: true }],
  ])("%s", async (_what, req, want) => {
    const s = setup();
    const r = await s.pane(req);
    expect(r.code).toBe(0);
    expect(s.runner.paneOpts).toEqual([want]);
  });

  test('styled "yes" is rejected', async () => {
    const s = setup();
    const r = await s.pane({ session_id: A, lines: 40, styled: "yes" });
    expect(r.code).toBe(2);
    expect(s.runner.paneOpts).toEqual([]);
  });
});
