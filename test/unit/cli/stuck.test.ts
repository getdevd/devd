/**
 * devd stuck and the done --blocked alias on a store file and a scripted runner: no git,
 * no process. The end-to-end path on a real worktree is in test/integration/cli/stuck.test.ts.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { sessionsLock } from "../../../src/sessions/spawn.ts";
import { blockedNoAsk } from "../../../src/tick/audit.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The secret the stored hash of each test session is of; the detached call carries it. */
const SECRET = "d4".repeat(32);
const ID1 = "00000000-0000-4000-8000-000000000001";
const ID2 = "00000000-0000-4000-8000-000000000002";
const TL = "00000000-0000-4000-8000-0000000000a1";
const INSIDE = {
  DEVD_SESSION_SECRET: SECRET,
  DEVD_SESSION_ID: ID1,
  DEVD_ROLE: "engineer",
  DEVD_CARD: "A-1",
};
const NOTICE = 'devd done --blocked is deprecated; use devd stuck "<reason>"\n';
const Q = "which greeting?";
const FLAGS = ["--cause", "c", "--tried", "t"];
const JOINED = `${Q} / Cause: c / Tried: t`;
const CONTEXT = "Card: A-1; project: p1";

const unexpected = async (): Promise<never> => {
  throw new Error("these tests start no session");
};

/** A runner whose sessions run until stopped; `detach` only records. */
class ScriptedRunner implements SessionRunner {
  readonly stops: string[] = [];
  readonly detached: (readonly string[])[] = [];
  failingStops = 0;
  failingDetaches = 0;
  /** Called when `detach` runs, to see what exists then. */
  onDetach: () => void = () => {};
  /** The detached call's result, as `devd done-handoff` records it. */
  onDetached: (handoffId: string) => void = () => {};
  readonly #stopped = new Set<string>();
  start = unexpected;
  resume = unexpected;
  usage: SessionRunner["usage"] = async () => ok(null);
  buckets: SessionRunner["buckets"] = async () => ok(null);
  idle = unexpected;
  pane = unexpected;
  sendKeys = unexpected;
  activity = unexpected;
  machineSessions = unexpected;
  outsideWork = unexpected;
  once = unexpected;
  status: SessionRunner["status"] = async (ref) =>
    ok(this.#stopped.has(ref.sessionId) ? "stopped" : "running");
  stop: SessionRunner["stop"] = async (ref) => {
    if (this.failingStops > 0) {
      this.failingStops--;
      return {
        ok: false,
        error: { kind: "stop-failed", detail: "did not stop" },
      };
    }
    this.stops.push(ref.sessionId);
    this.#stopped.add(ref.sessionId);
    return ok("stopped");
  };
  detach: SessionRunner["detach"] = async (argv) => {
    if (this.failingDetaches > 0) {
      this.failingDetaches--;
      return {
        ok: false,
        error: { kind: "detach-failed", detail: "the unit did not start" },
      };
    }
    this.onDetach();
    this.detached.push(argv);
    this.onDetached(argv[1] ?? "");
    return ok(undefined);
  };
}

type Hooks = Parameters<typeof import("../../../src/cli/done.ts")["stuckCommandWith"]>[0];

// Loaded inside the tests: a top-level import would fail the whole file on a base without the command.
const loadDone = async () => {
  const mod = await import("../../../src/cli/done.ts");
  expect(mod.stuckCommandWith).toBeDefined();
  expect(mod.doneCommandWith).toBeDefined();
  return mod;
};

const session = (over: Partial<Parameters<Store["insertSession"]>[0]>): NewSession => ({
  session_id: ID1,
  name: "eng:A-1",
  role: "engineer",
  card_id: "A-1",
  project: "p1",
  machine: "hq",
  runtime: "fake",
  handle: ID1,
  cwd: "/w",
  status: "running",
  started_at: 1,
  ...over,
});

function setup(rows: NewSession[] = [session({})]) {
  const clock = new FakeClock(5_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  // The project's TL is a known session, so tl:p1 is a valid address.
  store.insertSession(
    session({
      session_id: TL,
      name: "tl:p1",
      role: "tl",
      card_id: null,
      handle: TL,
    }),
  );
  for (const r of rows) {
    store.insertSession(r);
    store.setSessionSecretHash(r.session_id, hashSessionSecret(SECRET));
  }
  let transport: Transport | undefined;
  let git: CliDeps["git"] = () => async () => ok({ exitCode: 0, stdout: "", stderr: "" });
  const setGit = (factory: CliDeps["git"]) => {
    git = factory;
  };
  const setTransport = (value: Transport) => {
    transport = value;
  };
  const runner = new ScriptedRunner();
  runner.onDetached = (handoff_id) => store.appendEvent("done.handoff-completed", { handoff_id });
  const delivered: string[] = [];
  const hooksBase: Hooks = {
    deliverTo: async (_d, _c, to) => {
      delivered.push(to);
    },
  };
  /** Runs `devd <argv>` from a session (`env`) or from outside one. */
  async function cli(
    argv: readonly string[],
    env: Record<string, string> = {},
    hooks: Hooks = {},
    viaMain = false,
    split = false,
    stdin = "",
  ) {
    let out = "";
    let err = "";
    let notice = "";
    const deps: CliDeps = {
      clock,
      ...(transport === undefined ? {} : { transport }),
      env: { HOME: home, ...env },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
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
      codeHost: () => {
        throw new Error("no code host");
      },
      git,
      readStdin: async () => stdin,
      ...(split
        ? {
            notice: (t: string) => {
              notice += t;
            },
          }
        : {}),
    };
    const merged = { ...hooksBase, ...hooks };
    let code: number;
    if (viaMain) code = await main(argv, deps);
    else {
      const mod = await loadDone();
      const [cmd, ...rest] = argv;
      code = await (cmd === "stuck" ? mod.stuckCommandWith(merged) : mod.doneCommandWith(merged))(
        rest,
        deps,
      );
    }
    return split ? { code, out, err, notice } : { code, out, err };
  }
  const blocked = () => store.cardEvents("A-1").filter((e) => e.kind === "card.blocked");
  const asks = () => store.messagesOf(["tl:p1"]).filter((m) => m.type === "ask");
  const row = (id = ID1) => store.getSession(id);
  /** Plays the detached stop the way the real runner would, outside the session. */
  async function playDetached() {
    const [first] = runner.detached;
    if (first === undefined) throw new Error("nothing was detached");
    return cli(first, { DEVD_SESSION_SECRET: SECRET }, {}, true);
  }
  return {
    store,
    runner,
    delivered,
    home,
    cli,
    blocked,
    asks,
    row,
    playDetached,
    clock,
    setTransport,
    setGit,
  };
}

type T = ReturnType<typeof setup>;

function nothingChanged(t: T) {
  expect(t.blocked()).toEqual([]);
  expect(t.asks()).toEqual([]);
  expect(t.row()?.status).toBe("running");
  expect(t.runner.stops).toEqual([]);
  expect(t.runner.detached).toEqual([]);
}

test("remote Codex blocker is stored once and closes only the confirmed attempt", async () => {
  const fixture = setup([
    session({
      machine: "worker-a",
      runtime: "remote",
      launch_runner: "codex",
      project: null,
    }),
  ]);
  let stops = 0;
  fixture.setTransport({
    exec: async (machine, argv, opts) => {
      stops++;
      expect(machine).toBe("worker-a");
      expect(argv).toEqual(["devd", "worker", "codex-stop"]);
      expect(JSON.parse(opts.stdin ?? "")).toEqual({
        session_id: ID1,
        attempt_hash: hashSessionSecret(SECRET),
      });
      expect(fixture.store.messagesOf(["owner"]).filter((m) => m.type === "ask")).toHaveLength(1);
      return ok({
        exitCode: 0,
        stdout: JSON.stringify({ result: "stopped", session_id: ID1 }),
        stderr: "",
        pid: 1,
        signal: null,
        timedOut: false,
        truncated: false,
        durationMs: 0,
      });
    },
  });
  const block = () => fixture.cli(["hq", "codex-block", "A-1"], INSIDE, {}, true, false, JOINED);
  expect((await block()).code).toBe(0);
  expect((await block()).code).toBe(0);
  expect(stops).toBe(1);
  expect(fixture.blocked()).toHaveLength(1);
  expect(fixture.row()?.exit_reason).toBe("blocked");
});

test("remote Codex completion requires a landing and closes only the confirmed attempt", async () => {
  const fixture = setup([
    session({ machine: "worker-a", runtime: "remote", launch_runner: "codex" }),
  ]);
  let stops = 0;
  fixture.setTransport({
    exec: async (machine, argv, opts) => {
      stops++;
      expect(machine).toBe("worker-a");
      expect(argv).toEqual(["devd", "worker", "codex-stop"]);
      expect(JSON.parse(opts.stdin ?? "")).toEqual({
        session_id: ID1,
        attempt_hash: hashSessionSecret(SECRET),
      });
      expect(fixture.store.eventsOfKind("card.done")).toHaveLength(1);
      if (stops === 1) return err({ kind: "unreachable", detail: "worker reply lost" });
      return ok({
        exitCode: 0,
        stdout: JSON.stringify({ result: "not-running", session_id: ID1 }),
        stderr: "",
        pid: 1,
        signal: null,
        timedOut: false,
        truncated: false,
        durationMs: 0,
      });
    },
  });

  const finish = (card = "A-1") => fixture.cli(["hq", "codex-done", card], INSIDE, {}, true);
  expect((await finish()).err).toContain("has not landed");
  expect((await finish("A-2")).err).toContain("only the current Codex Engineer");
  expect(stops).toBe(0);
  fixture.store.recordMerge({
    card_id: CardId.parse("A-1"),
    repo: "repo",
    merge_time: 4_000,
    card_class: "1-3",
  });
  expect((await finish()).err).toContain("completion recorded; worker stop pending");
  expect((await finish()).code).toBe(0);
  expect((await finish()).code).toBe(0);
  expect(stops).toBe(2);
  expect(fixture.store.eventsOfKind("card.done")).toHaveLength(1);
  expect(fixture.row()?.exit_reason).toBe("done");
});

test("remote Codex completion advances a held landing without stopping twice", async () => {
  const fixture = setup([
    session({ machine: "worker-a", runtime: "remote", launch_runner: "codex" }),
  ]);
  const card = CardId.parse("A-1");
  const commit = "a".repeat(40);
  fixture.store.recordMerge({ card_id: card, repo: "repo", merge_time: 4_000, card_class: "1-3" });
  fixture.store.recordLanding(card, commit);
  let stops = 0;
  fixture.setTransport({
    exec: async () => {
      stops++;
      return ok({
        exitCode: 0,
        stdout: JSON.stringify({ result: "not-running", session_id: ID1 }),
        stderr: "",
        pid: 1,
        signal: null,
        timedOut: false,
        truncated: false,
        durationMs: 0,
      });
    },
  });
  const finish = () => fixture.cli(["hq", "codex-done", card], INSIDE, {}, true);
  expect((await finish()).out).toContain("post-merge check pending");
  expect(fixture.store.eventsOfKind("card.held")).toHaveLength(1);
  expect(fixture.store.eventsOfKind("card.done")).toHaveLength(0);
  fixture.store.recordPmvVerdict(
    { card_id: card, commit_sha: commit, verdict: "PASS", criteria: "[]" },
    {
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 0,
    },
  );
  expect((await finish()).out).toBe("done A-1\n");
  expect((await finish()).out).toBe("done A-1\n");
  expect(fixture.store.eventsOfKind("card.done")).toHaveLength(1);
  expect(stops).toBe(1);
});

test("remote Codex verification uses the caller's authenticated attempt and assigned worker", async () => {
  const fixture = setup([
    session({ machine: "worker-a", runtime: "remote", launch_runner: "codex" }),
    session({ session_id: ID2, verifier: true, started_at: 2, status: "gone" }),
  ]);
  const commit = "a".repeat(40);
  fixture.setTransport({
    exec: async (machine, argv, opts) => {
      fixture.store.setSessionSecretHash(ID1, hashSessionSecret("rotated"));
      expect(machine).toBe("worker-a");
      expect(argv).toEqual(["devd", "worker", "codex-verify"]);
      expect(JSON.parse(opts.stdin ?? "")).toEqual({
        session_id: ID1,
        attempt_hash: hashSessionSecret(SECRET),
        commit,
        secret: SECRET,
        verify: { full: false, check: ".devd/check.json" },
      });
      return ok({
        exitCode: 0,
        stdout: JSON.stringify({
          result: "verified",
          code: 1,
          stdout: "",
          stderr: "test failed",
        }),
        stderr: "",
        pid: 1,
        signal: null,
        timedOut: false,
        truncated: false,
        durationMs: 0,
      });
    },
  });
  const argv = [
    "hq",
    "codex-publish",
    "A-1",
    commit,
    JSON.stringify({ full: false, check: ".devd/check.json" }),
  ];
  expect(await fixture.cli(argv, INSIDE, {}, true)).toMatchObject({
    code: 1,
    err: "test failed",
  });
  expect((await fixture.cli(argv, INSIDE, {}, true)).err).toContain("authenticated Engineer");
});

test("remote Codex review submits only the assigned card's typed review operation", async () => {
  const fixture = setup([
    session({ machine: "worker-a", runtime: "remote", launch_runner: "codex" }),
  ]);
  const commit = "a".repeat(40);
  const review = {
    kind: "reply",
    finding: "finding-1",
    choice: "fixed",
    value: commit,
  };
  let calls = 0;
  fixture.setTransport({
    exec: async (machine, argv, opts) => {
      calls++;
      expect(machine).toBe("worker-a");
      expect(argv).toEqual(["devd", "worker", "codex-review"]);
      expect(JSON.parse(opts.stdin ?? "")).toEqual({
        session_id: ID1,
        attempt_hash: hashSessionSecret(SECRET),
        commit,
        secret: SECRET,
        review,
      });
      return ok({
        exitCode: 0,
        stdout: JSON.stringify({
          result: "reviewed",
          code: 0,
          stdout: "reply recorded",
          stderr: "",
        }),
        stderr: "",
        pid: 1,
        signal: null,
        timedOut: false,
        truncated: false,
        durationMs: 0,
      });
    },
  });
  const call = (card: string, operation: unknown) =>
    fixture.cli(["hq", "codex-publish", card, commit, JSON.stringify(operation)], INSIDE, {}, true);
  expect((await call("A-2", { review })).code).not.toBe(0);
  expect((await call("A-1", { review: { ...review, repo: "/other" } })).code).not.toBe(0);
  expect(await call("A-1", { review })).toMatchObject({
    code: 0,
    out: "reply recorded",
  });
  expect(calls).toBe(1);
});

test("remote Codex verify relays a moved base for the submitted commit only", async () => {
  const fixture = setup([
    session({ machine: "worker-a", runtime: "remote", launch_runner: "codex" }),
  ]);
  const commit = "a".repeat(40);
  const plan = { head: commit, base: "b".repeat(40), upstream: "c".repeat(40) };
  let replyHead = commit;
  fixture.setTransport({
    exec: async (machine, argv, opts) => {
      expect(machine).toBe("worker-a");
      expect(argv).toEqual(["devd", "worker", "codex-verify"]);
      expect(JSON.parse(opts.stdin ?? "")).toMatchObject({
        session_id: ID1,
        attempt_hash: hashSessionSecret(SECRET),
        commit,
        verify: { full: false },
      });
      return ok({
        exitCode: 0,
        stdout: JSON.stringify({ result: "rebase-needed", plan: { ...plan, head: replyHead } }),
        stderr: "",
        pid: 1,
        signal: null,
        timedOut: false,
        truncated: false,
        durationMs: 0,
      });
    },
  });
  const verify = () =>
    fixture.cli(["hq", "codex-publish", "A-1", commit, '{"full":false}'], INSIDE, {}, true);

  const result = await verify();
  expect(result.code).toBe(75);
  expect(JSON.parse(result.out)).toEqual(plan);
  replyHead = "d".repeat(40);
  const mismatch = await verify();
  expect(mismatch.code).not.toBe(75);
  expect(mismatch.err).toContain("worker returned a plan for a different commit");
});

test("remote Codex ship requests a bundle only from the assigned worker", async () => {
  const fixture = setup([
    session({ machine: "worker-a", runtime: "remote", launch_runner: "codex" }),
  ]);
  const repo = join(fixture.home, "repo");
  mkdirSync(join(repo, ".devd"), { recursive: true });
  writeFileSync(
    join(repo, ".devd", "config.json"),
    '{"default_branch":"stable","lint":["true"],"build_only":["true"]}',
  );
  fixture.setGit(
    () => async () =>
      ok({
        exitCode: 0,
        stdout: `${repo}\n${join(repo, ".git")}\n`,
        stderr: "",
      }),
  );
  writeFileSync(
    join(fixture.home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "m",
      projects: { p1: { repo, connection: "one" } },
      connections: {
        one: {
          kind: "linear",
          workspace: "personal",
          team: "A",
          api_key_env: "LINEAR_KEY",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
    }),
  );
  const commit = "a".repeat(40);
  const verbs: string[] = [];
  fixture.setTransport({
    exec: async (machine, argv, opts) => {
      expect(machine).toBe("worker-a");
      const verb = argv[2] ?? "";
      expect(JSON.parse(opts.stdin ?? "")).toEqual({
        session_id: ID1,
        attempt_hash: hashSessionSecret(SECRET),
        commit,
        ...(verb === "codex-bundle" ? { default_branch: "stable" } : {}),
      });
      verbs.push(verb);
      const reply =
        verb === "codex-publish"
          ? { result: "published", commit }
          : { result: "bundle", branch: "devd/A-2", base: commit, bundle: "dGVzdA==" };
      return ok({
        exitCode: 0,
        stdout: JSON.stringify(reply),
        stderr: "",
        pid: 1,
        signal: null,
        timedOut: false,
        truncated: false,
        durationMs: 0,
      });
    },
  });
  const run = (card: string) =>
    fixture.cli(
      ["hq", "codex-publish", card, commit, '{"ship":{"follow":false}}'],
      INSIDE,
      {},
      true,
    );
  expect((await run("A-2")).err).toContain("own card");
  expect(verbs).toEqual([]);
  expect((await run("A-1")).err).toContain("different branch");
  expect(verbs).toEqual(["codex-publish", "codex-bundle"]);
});

describe("devd stuck", () => {
  test.each<"blocked" | "done">(["blocked", "done"])(
    "ended %s session exposes context only for blocked retry",
    async (reason) => {
      const t = setup();
      expect(t.store.recordSessionExit(ID1, reason)).toBe(true);
      await t.cli(["stuck", Q, ...FLAGS], INSIDE, {}, true);
      const expected = reason === "blocked" ? CONTEXT : "Card: unavailable; project: unavailable";
      expect(t.asks()[0]?.text).toBe(`${JOINED}\n${expected}`);
    },
  );
  test("worker sends authenticated local session context over existing transport", async () => {
    const t = setup();
    writeFileSync(
      join(t.home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "m",
        hq: { host: "fixture", user: "u", key: "/fixture" },
      }),
    );
    const calls: (readonly string[])[] = [];
    t.setTransport({
      exec: async (_machine, argv) => {
        calls.push(argv);
        return ok({
          exitCode: 0,
          stdout: "{}",
          stderr: "",
          pid: 1,
          signal: null,
          timedOut: false,
          truncated: false,
          durationMs: 0,
        });
      },
    });
    await t.cli(["stuck", Q, ...FLAGS], INSIDE, {}, true);
    const ask = calls.find((argv) => argv.includes("ask"));
    expect(ask?.slice(-3)).toEqual(["ask", "tl:p1", `${JOINED}\n${CONTEXT}`]);
    expect(t.asks()).toEqual([]);
  });

  test("authenticated context comes from the session, not the environment", async () => {
    const t = setup();
    const res = await t.cli(
      ["stuck", Q, ...FLAGS],
      { ...INSIDE, DEVD_CARD: "SECRET-CARD", DEVD_PROJECT: "SECRET-PROJECT" },
      {},
      true,
    );
    expect(res.code).toBe(0);
    expect(t.asks()[0]?.text).toBe(`${JOINED}\n${CONTEXT}`);
    expect(t.asks()[0]?.text).not.toContain("SECRET");
    expect(t.blocked()[0]?.data.reason).toBe(JOINED);
  });
  test.each([undefined, "wrong"])(
    "unverified session fields are unavailable (%s)",
    async (secret) => {
      const t = setup();
      const res = await t.cli(
        ["stuck", Q, ...FLAGS],
        { ...INSIDE, DEVD_SESSION_SECRET: secret ?? "" },
        {},
        true,
      );
      expect(res.code).toBe(0);
      expect(t.asks()[0]?.text).toBe(`${JOINED}\nCard: unavailable; project: unavailable`);
      expect(t.blocked()).toHaveLength(1);
    },
  );
  test.each(["stuck", "done"])(
    "long %s reason is refused without effects, then retry blocks",
    async (command) => {
      const t = setup();
      const args = (reason: string) =>
        command === "stuck"
          ? ["stuck", reason, ...FLAGS]
          : ["done", "--card", "A-1", "--blocked", reason];
      // The stuck reason is joined with the cause and the tried text before the limit applies.
      const room = command === "stuck" ? 1000 - Array.from(" / Cause: c / Tried: t").length : 1000;
      const rejected = await t.cli(args("😀".repeat(room + 1)), INSIDE, {}, true);
      expect(rejected.code).toBe(2);
      expect(rejected.err).toContain("shorten it and retry");
      nothingChanged(t);
      expect((await t.cli(args("😀".repeat(room)), INSIDE, {}, true)).code).toBe(0);
      expect(t.asks()).toHaveLength(1);
      expect(t.blocked()).toHaveLength(1);
    },
  );
  test("the TL receives the cause and what was tried", async () => {
    const t = setup();
    const res = await t.cli(["stuck", "x", "--cause", "c", "--tried", "t"], INSIDE, {}, true);
    expect(res.code).toBe(0);
    expect(t.blocked()[0]?.data.reason).toBe("x / Cause: c / Tried: t");
    expect(t.asks()[0]?.text).toContain("Cause: c");
    expect(t.asks()[0]?.text).toContain("Tried: t");
  });
  test.each([
    ["--cause", ["--tried", "t"]],
    ["--cause", ["--cause", "  ", "--tried", "t"]],
    ["--tried", ["--cause", "c"]],
    ["--tried", ["--cause", "c", "--tried", " "]],
  ])("a missing or blank %s exits 2 and names the flag", async (flag, extra) => {
    const t = setup();
    const res = await t.cli(["stuck", "x", ...extra], INSIDE, {}, true);
    expect(res.code).toBe(2);
    expect(res.err).toContain(`${flag} is required`);
    expect(res.err).toContain("find the cause and try a fix first");
    nothingChanged(t);
  });
  test("a joined text over 1000 characters is refused", async () => {
    const t = setup();
    const res = await t.cli(
      ["stuck", "x", "--cause", "c".repeat(500), "--tried", "t".repeat(500)],
      INSIDE,
      {},
      true,
    );
    expect(res.code).toBe(2);
    expect(res.err).toContain("reason exceeds 1000 Unicode characters; shorten it and retry");
    nothingChanged(t);
  });
  test("missing project warns and retains the blocker", async () => {
    const t = setup([session({ project: null })]);
    const res = await t.cli(["stuck", Q, ...FLAGS], INSIDE, {}, true);
    expect(res.err).toContain("project unavailable; ask cannot be routed");
    expect(t.asks()).toHaveLength(0);
    expect(t.blocked()).toHaveLength(1);
  });

  test("inside the Engineer's session: one block, the ask stored and the TL woken before the detach, then the stop", async () => {
    const t = setup();
    const atDetach: { asks: string[]; delivered: string[] }[] = [];
    t.runner.onDetach = () =>
      atDetach.push({
        asks: t.asks().map((m) => `${m.type}|${m.from_addr}|${m.to_addr}|${m.text}`),
        delivered: [...t.delivered],
      });
    const res = await t.cli(["stuck", Q, ...FLAGS], INSIDE);
    expect(res.code).toBe(0);
    expect(res.err).toBe("");
    expect(res.out).toBe("blocked A-1: stopping hq/eng:A-1 outside the session\n");
    expect(atDetach).toEqual([
      {
        asks: [`ask|${ID1}|tl:p1|${JOINED}\n${CONTEXT}`],
        delivered: ["tl:p1"],
      },
    ]);
    expect(t.blocked().map((e) => e.data)).toEqual([{ card: "A-1", session: ID1, reason: JOINED }]);
    expect(t.asks()).toHaveLength(1);
    expect(t.delivered).toEqual(["tl:p1"]);
    expect(t.runner.detached).toHaveLength(1);
    expect(t.row()?.status).toBe("running");
    const played = await t.playDetached();
    expect(played.code).toBe(0);
    expect(t.row()).toMatchObject({ status: "gone", exit_reason: "blocked" });
    expect(blockedNoAsk(t.store, t.clock.now() + 31 * 60_000)).toEqual([]);
  });

  test("inside the Engineer's session with the sessions lock held: the ask still reaches the TL", async () => {
    const t = setup();
    const lock = await sessionsLock({
      lockDir: join(t.home, ".devd", "locks"),
      clock: t.clock,
    });
    if (!lock.ok) throw new Error(lock.error);
    try {
      await t.cli(["stuck", Q, ...FLAGS], INSIDE);
    } finally {
      lock.value.release();
    }
    expect(t.asks().map((m) => `${m.from_addr}|${m.to_addr}|${m.text}`)).toEqual([
      `${ID1}|tl:p1|${JOINED}\n${CONTEXT}`,
    ]);
  });

  test("outside a session with --card: blocks, stores no message, prints the blocked line", async () => {
    const t = setup();
    const res = await t.cli(["stuck", Q, ...FLAGS, "--card", "A-1"]);
    expect(res).toEqual({
      code: 0,
      out: "blocked A-1: stopped hq/eng:A-1, no worktree recorded\n",
      err: "",
    });
    expect(t.asks()).toEqual([]);
    expect(t.delivered).toEqual([]);
    expect(t.blocked()).toHaveLength(1);
    expect(t.row()).toMatchObject({ status: "gone", exit_reason: "blocked" });
  });

  test("a stop that fails outside a session: nonzero, one block, no ask; a retry stops it", async () => {
    const t = setup();
    t.runner.failingStops = 1;
    const failed = await t.cli(["stuck", Q, ...FLAGS, "--card", "A-1"]);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("did not stop");
    expect(t.blocked()).toHaveLength(1);
    expect(t.asks()).toEqual([]);
    expect(t.row()?.status).toBe("running");
    expect((await t.cli(["stuck", Q, ...FLAGS, "--card", "A-1"])).code).toBe(0);
    expect(t.row()).toMatchObject({ status: "gone", exit_reason: "blocked" });
  });

  test("a rejected detach inside the session: nonzero, one ask, session live; a retry adds a second block and ask", async () => {
    const t = setup();
    t.runner.failingDetaches = 1;
    const failed = await t.cli(["stuck", Q, ...FLAGS], INSIDE);
    expect(failed.code).toBe(1);
    expect(t.blocked()).toHaveLength(1);
    expect(t.asks()).toHaveLength(1);
    expect(t.row()?.status).toBe("running");
    expect((await t.cli(["stuck", Q, ...FLAGS], INSIDE)).code).toBe(0);
    expect(t.blocked()).toHaveLength(2);
    expect(t.asks()).toHaveLength(2);
    expect((await t.playDetached()).code).toBe(0);
    expect(t.row()?.exit_reason).toBe("blocked");
  });

  test.each([
    ["no reason", ["stuck"], {}],
    ["an empty reason", ["stuck", ""], INSIDE],
    ["a blank reason", ["stuck", "   "], INSIDE],
    ["an unknown flag", ["stuck", Q, ...FLAGS, "--bogus"], INSIDE],
    ["outside a session without --card", ["stuck", Q, ...FLAGS], {}],
    ["a --card other than the session's", ["stuck", Q, ...FLAGS, "--card", "A-2"], INSIDE],
  ])("exit 2 and nothing changed: %s", async (_name, argv, env) => {
    const t = setup();
    expect((await t.cli(argv, env)).code).toBe(2);
    nothingChanged(t);
  });

  test.each([[[]], [["--card", "A-1"]]])("a session with no card exits 2 (%j)", async (extra) => {
    const t = setup([session({ card_id: null })]);
    expect((await t.cli(["stuck", Q, ...FLAGS, ...extra], INSIDE)).code).toBe(2);
    nothingChanged(t);
  });

  test("a non-Engineer session exits 2", async () => {
    const t = setup([session({ role: "tl", name: "tl:p2" })]);
    expect((await t.cli(["stuck", Q, ...FLAGS], INSIDE)).code).toBe(2);
    nothingChanged(t);
  });

  test("a session that is not the card's picked Engineer exits 2", async () => {
    const t = setup([
      session({}),
      session({
        session_id: ID2,
        name: "eng:A-1b",
        handle: ID2,
        started_at: 2,
      }),
    ]);
    expect((await t.cli(["stuck", Q, ...FLAGS], INSIDE)).code).toBe(2);
    nothingChanged(t);
  });

  test.each([
    ["no --card", []],
    ["a matching --card", ["--card", "A-1"]],
  ])(
    "a session with a card but no project blocks and stores no message (%s)",
    async (_n, extra) => {
      const t = setup([session({ project: null })]);
      const res = await t.cli(["stuck", Q, ...FLAGS, ...extra], INSIDE);
      expect(res.code).toBe(0);
      expect(res.err).toContain("project unavailable; ask cannot be routed");
      expect(t.delivered).toEqual([]);
      expect(t.blocked()).toHaveLength(1);
      expect(t.asks()).toEqual([]);
      expect((await t.playDetached()).code).toBe(0);
      expect(t.row()?.exit_reason).toBe("blocked");
    },
  );
});

describe("a message that fails", () => {
  const full = () => {
    throw new Error("db full");
  };
  const down = async () => {
    throw new Error("delivery down");
  };
  const cases: [string, "stuck" | "done", Hooks, number][] = [
    ["storing, stuck", "stuck", { addMessage: full }, 0],
    ["delivering, stuck", "stuck", { deliverTo: down }, 1],
    ["storing, alias", "done", { addMessage: full }, 0],
    ["delivering, alias", "done", { deliverTo: down }, 1],
  ];
  test.each(cases)("%s: one warning, exit 0, the block stands", async (_n, cmd, hooks, count) => {
    const t = setup();
    const argv =
      cmd === "stuck" ? ["stuck", Q, ...FLAGS] : ["done", "--card", "A-1", "--blocked", Q];
    const res = await t.cli(argv, INSIDE, hooks);
    expect(res.code).toBe(0);
    const warnings = res.err.split("\n").filter((l) => l.includes("warning:"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toStartWith(`devd ${cmd}: warning:`);
    expect(res.err.startsWith(cmd === "done" ? NOTICE : "devd stuck: warning:")).toBe(true);
    expect(t.blocked()).toHaveLength(1);
    expect(t.asks()).toHaveLength(count);
    expect(t.runner.detached).toHaveLength(1);
    expect((await t.playDetached()).code).toBe(0);
    expect(t.row()?.exit_reason).toBe("blocked");
  });

  test.each<"stuck" | "done">(["stuck", "done"])(
    "an unknown project (%s): no message, one warning, exit 0",
    async (cmd) => {
      const t = setup([session({ project: "ghost" })]);
      const argv =
        cmd === "stuck" ? ["stuck", Q, ...FLAGS] : ["done", "--card", "A-1", "--blocked", Q];
      const res = await t.cli(argv, INSIDE);
      expect(res.code).toBe(0);
      expect(res.err.split("\n").filter((l) => l.includes("warning:"))).toHaveLength(1);
      expect(res.err).toContain(`devd ${cmd}: warning:`);
      expect(t.store.messagesOf(["tl:ghost"])).toEqual([]);
      expect(t.blocked()).toHaveLength(1);
      expect(t.runner.detached).toHaveLength(1);
      expect((await t.playDetached()).code).toBe(0);
      expect(t.row()?.exit_reason).toBe("blocked");
    },
  );
});

describe("devd done --blocked as an alias", () => {
  test("inside the session: the notice once, one ask, the same handoff line", async () => {
    const t = setup();
    const res = await t.cli(["done", "--card", "A-1", "--blocked", "x"], INSIDE);
    expect(res.code).toBe(0);
    expect(res.err).toBe(NOTICE);
    expect(res.out).toBe("blocked A-1: stopping hq/eng:A-1 outside the session\n");
    expect(t.asks().map((m) => [m.type, m.from_addr, m.to_addr, m.text])).toEqual([
      ["ask", ID1, "tl:p1", `x\n${CONTEXT}`],
    ]);
    expect((await t.playDetached()).code).toBe(0);
    expect(t.row()?.exit_reason).toBe("blocked");
  });

  test("outside a session: blocks, no message, the notice and the stuck stdout", async () => {
    const t = setup();
    const res = await t.cli(["done", "--card", "A-1", "--blocked", "x"]);
    expect(res).toEqual({
      code: 0,
      out: "blocked A-1: stopped hq/eng:A-1, no worktree recorded\n",
      err: NOTICE,
    });
    expect(t.asks()).toEqual([]);
  });

  test("done without --blocked prints no notice", async () => {
    const t = setup();
    const res = await t.cli(["done", "--card", "A-1"]);
    expect(res.err).not.toContain("deprecated");
  });

  test("the router lists stuck and done's usage marks --blocked deprecated", async () => {
    const t = setup();
    const usage = await t.cli([], {}, {}, true);
    expect(usage.err + usage.out).toContain(
      'stuck "<reason>" --cause "<text>" --tried "<text>" [--card <id>]',
    );
    const bad = await t.cli(["done", "--bogus"], {}, {}, true);
    expect(bad.err).toContain("deprecated, use devd stuck");
  });
});

describe("the ended notice of a blocked Engineer names its ask", () => {
  const notices = (t: T) =>
    t.store
      .messagesOf(["tl:p1"])
      .filter((m) => m.from_addr === "devd")
      .map((m) => m.text);
  const OLD = `A-1 ended (blocked: ${JOINED})`;

  test("devd stuck inside the session: the notice reads see ask <the ask's id>", async () => {
    const t = setup();
    expect((await t.cli(["stuck", Q, ...FLAGS], INSIDE)).code).toBe(0);
    const [ask] = t.asks();
    expect(ask?.text).toBe(`${JOINED}\n${CONTEXT}`);
    expect((await t.playDetached()).code).toBe(0);
    expect(notices(t)).toEqual([`A-1 ended (blocked: see ask ${ask?.id})`]);
  });

  test("no ask from the session: the notice quotes the reason", async () => {
    const t = setup();
    expect((await t.cli(["stuck", Q, ...FLAGS, "--card", "A-1"])).code).toBe(0);
    expect(t.asks()).toEqual([]);
    expect(notices(t)).toEqual([OLD]);
  });

  test.each([
    ["an ask from the session with other text", ID1, "tl:p1", `another question\n${CONTEXT}`],
    ["an ask from the session that only starts with the reason", ID1, "tl:p1", `${JOINED} later`],
    ["an ask with the reason from another session", ID2, "tl:p1", `${JOINED}\n${CONTEXT}`],
    ["a matching ask from the session sent only to em", ID1, "em", `${JOINED}\n${CONTEXT}`],
  ])("%s: the notice quotes the reason", async (_n, from, to, text) => {
    const t = setup();
    t.store.addMessage({ kind: "session-ask", type: "ask", from, to, text });
    expect((await t.cli(["stuck", Q, ...FLAGS, "--card", "A-1"])).code).toBe(0);
    expect(notices(t)).toEqual([OLD]);
  });

  test("an ask to tl:p1 that a TL handover moved to the new TL session still matches", async () => {
    const t = setup();
    expect((await t.cli(["stuck", Q, ...FLAGS], INSIDE)).code).toBe(0);
    const [ask] = t.asks();
    if (ask === undefined) throw new Error("no ask");
    // The ask had reached the old TL's session; the new TL's start moves it on.
    const raw = new Database(join(t.home, ".devd", "devd.db"));
    raw.run("UPDATE messages SET to_addr = ? WHERE id = ?", [TL, ask.id]);
    raw.close();
    const TL2 = "00000000-0000-4000-8000-0000000000a2";
    expect(t.store.recordSessionExit(TL, "stop")).toBe(true);
    t.store.insertSession(
      session({
        session_id: TL2,
        name: "tl:p1",
        role: "tl",
        card_id: null,
        handle: TL2,
      }),
    );
    t.store.replayToTl(TL2);
    expect(t.store.getMessage(ask.id)?.to_addr).toBe(TL2);
    expect((await t.playDetached()).code).toBe(0);
    expect(notices(t)).toEqual([`A-1 ended (blocked: see ask ${ask.id})`]);
  });
});

describe("done's warnings are notices, not the recorded failure line", () => {
  test("done --blocked that fails in a session records the failure, not the deprecation", async () => {
    const t = setup();
    const res = await t.cli(
      ["done", "--card", "A-1", "--blocked", "😀".repeat(1001)],
      INSIDE,
      {},
      true,
    );
    expect(res.code).toBe(2);
    expect(res.err.startsWith(NOTICE)).toBe(true);
    const lines = t.store.eventsOfKind("command.failed").map((e) => e.data.line);
    expect(lines).toEqual([
      "devd done: reason exceeds #### Unicode characters; shorten it and retry",
    ]);
  });

  test("a failed ask delivery is a notice", async () => {
    const t = setup();
    const down = async () => {
      throw new Error("delivery down");
    };
    const res = await t.cli(
      ["done", "--card", "A-1", "--blocked", Q],
      INSIDE,
      { deliverTo: down },
      false,
      true,
    );
    expect(res.code).toBe(0);
    expect("notice" in res ? res.notice : "").toContain(
      "warning: ask not delivered: delivery down",
    );
    expect(res.err).toBe("");
  });

  test("a missing project is a notice", async () => {
    const t = setup([session({ project: null })]);
    const res = await t.cli(["stuck", Q, ...FLAGS], INSIDE, {}, false, true);
    expect("notice" in res ? res.notice : "").toContain(
      "project unavailable; ask cannot be routed",
    );
    expect(res.err).toBe("");
  });
});
