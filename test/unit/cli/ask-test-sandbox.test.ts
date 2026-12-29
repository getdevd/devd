import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runAskWorker } from "../../../src/cli/ask-worker.ts";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { pushOwnerMessages } from "../../../src/poll/owner-push.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { buildOwnerDigest } from "../../../src/tick/em-digest.ts";
import { sendOnly } from "../../helpers/send-only-transport.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Seat = { id: string; name: string; role: "tl" | "engineer" | "em" };
const SESSIONS: Record<"tl" | "eng" | "ver", Seat> = {
  tl: { id: "00000000-0000-4000-8000-0000000000a1", name: "tl:p1", role: "tl" },
  eng: { id: "00000000-0000-4000-8000-0000000000a2", name: "eng:C-1", role: "engineer" },
  ver: { id: "00000000-0000-4000-8000-0000000000a3", name: "ver:C-1", role: "engineer" },
};
const CONFIG: Config = {
  em: { quiet_start: "10:00", quiet_end: "10:00" },
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "t",
      api_key_env: "KEY",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
};
const QUOTE = "Deploys to staging need no owner approval.";

function rig() {
  const clock = new FakeClock(5_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", projects: { p1: { repo: "/p" } } }),
  );
  writeFileSync(join(home, "decisions.md"), `${QUOTE}\n`);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const em: Seat = { id: "00000000-0000-4000-8000-0000000000e1", name: "em", role: "em" };
  for (const s of [em, ...Object.values(SESSIONS)])
    store.insertSession({
      session_id: s.id,
      name: s.name,
      role: s.role,
      card_id: null,
      project: "p1",
      machine: "hq",
      runtime: "fake",
      handle: s.id,
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
  return { clock, home, store };
}

async function ask(r: ReturnType<typeof rig>, argv: string[], session?: string) {
  const unexpected = async (): Promise<never> => {
    throw new Error("unexpected");
  };
  const runner: SessionRunner = {
    start: unexpected,
    resume: unexpected,
    stop: unexpected,
    idle: unexpected,
    pane: unexpected,
    sendKeys: unexpected,
    activity: unexpected,
    machineSessions: unexpected,
    outsideWork: unexpected,
    once: unexpected,
    detach: unexpected,
    usage: async () => ok(null),
    buckets: async () => ok(null),
    status: async () => ok("running"),
  };
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock: r.clock,
    env: {
      HOME: r.home,
      ...(session === undefined
        ? {}
        : { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: session }),
    },
    cwd: r.home,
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
    git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
    readStdin: async () => "",
  };
  const code = await main(argv, deps);
  return { code, out, err };
}

const TEST_ASK = [
  "ask",
  "owner",
  "may I deploy to staging?",
  "--class",
  "owner-decision",
  "--test",
];

describe("devd ask --test", () => {
  for (const [who, s] of Object.entries(SESSIONS)) {
    test(`a ${who} session stores a sandbox ask`, async () => {
      const r = rig();
      const res = await ask(r, TEST_ASK, s.id);
      expect(res.code).toBe(0);
      const row = r.store.messagesSince(0).find((m) => m.type === "ask");
      expect(row?.to_addr).toBe("sandbox");
      expect(row?.message_class).toBe("sandbox");
      expect(row?.ask_kind).toBe("owner-decision");
      expect(row?.card_id ?? null).toBeNull();
    });
  }

  test("another class, a card, or no session is refused and stores nothing", async () => {
    const r = rig();
    const bad = [
      ["ask", "owner", "q", "--class", "BLOCKED", "--test"],
      [...TEST_ASK, "--card", "C-1"],
      ["ask", "owner", "q", "--test"],
      ["ask", "em", "q", "--class", "owner-decision", "--test"],
    ];
    for (const argv of bad) expect((await ask(r, argv, SESSIONS.ver.id)).code).not.toBe(0);
    expect((await ask(r, TEST_ASK)).code).not.toBe(0);
    expect(r.store.messagesSince(0)).toHaveLength(0);
  });

  test("the owner's lists, count, push, digest and turns never hold it; a real owner ask does", async () => {
    const r = rig();
    expect((await ask(r, TEST_ASK, SESSIONS.ver.id)).code).toBe(0);
    const seen = () => {
      const digest = buildOwnerDigest(r.store, CONFIG, {}, r.clock.now(), { write: false });
      return {
        asks: r.store.ownerAsks().map((m) => m.id),
        open: r.store.openOwnerMessages().map((m) => m.id),
        pushed: r.store.ownerMessagesAfter(0).map((m) => m.id),
        turns: r.store.pendingMessages(["owner", "em"]).map((m) => m.id),
        digest: digest.you.length,
      };
    };
    expect(seen()).toEqual({ asks: [], open: [], pushed: [], turns: [], digest: 0 });
    const real = r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "owner",
      text: "a real owner ask",
      class: "owner-decision",
      ask_kind: "owner-decision",
    });
    const after = seen();
    expect(after.asks).toEqual([real]);
    expect(after.open).toEqual([real]);
    expect(after.pushed).toEqual([real]);
    expect(after.digest).toBe(1);
    expect(after.turns).not.toContain(1);
  });

  test("no push goes out and no pane or model call starts for it; a real owner ask is pushed", async () => {
    const r = rig();
    const sent: string[] = [];
    const push = async () =>
      pushOwnerMessages({
        store: r.store,
        clock: r.clock,
        config: { owner_push: undefined, em: CONFIG.em },
        env: {},
        transport: sendOnly(async (m) => {
          sent.push(m.text);
          return ok(undefined);
        }),
        lockDir: tempDir(),
        warn: () => {},
      });
    await push();
    expect((await ask(r, TEST_ASK, SESSIONS.ver.id)).code).toBe(0);
    const real = await ask(
      r,
      ["ask", "owner", "BLOCKED: a real owner ask", "--class", "owner-decision", "--default", "no"],
      "00000000-0000-4000-8000-0000000000e1",
    );
    expect(real.err).toBe("");
    expect(real.code).toBe(0);
    await push();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("a real owner ask");
    expect(sent.join("\n")).not.toContain("may I deploy");

    const typed: string[] = [];
    const stub = new StubRunner();
    const calls: string[] = [];
    const watch = new Proxy(stub, {
      get(target, key, recv) {
        const v = Reflect.get(target, key, recv);
        if (key === "start" || key === "resume" || key === "once")
          return (...args: unknown[]) => {
            calls.push(String(key));
            return Reflect.apply(v, target, args);
          };
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const life = {
      store: r.store,
      runner: watch,
      clock: r.clock,
      lockDir: join(r.home, ".devd", "locks"),
      rolesDir: tempDir(),
      waitsDir: join(r.home, ".devd", "waits"),
      typeInto: async (_row: unknown, text: string) => {
        typed.push(text);
        return null;
      },
    };
    const cli: CliDeps = {
      clock: r.clock,
      env: { HOME: r.home },
      cwd: r.home,
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: () => {
        throw new Error("not used");
      },
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: storedVerifyResults,
      runner: () => watch,
      git: () => NO_GIT,
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => "",
    };
    await tickPass(cli, {}, life, main);
    expect(typed.filter((t) => t.includes("may I deploy"))).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("the ask worker answers it with one ok ask.call", async () => {
    const r = rig();
    await ask(r, TEST_ASK, SESSIONS.ver.id);
    const once: SessionRunner["once"] = async (req) =>
      ok({
        value: req.schema.parse({ action: "answer", quote: QUOTE, text: "Yes." }),
        usage: {
          input_tokens: 1,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 1,
        },
        model: "m",
      });
    const res = await runAskWorker(
      {
        store: r.store,
        clock: r.clock,
        runner: { once },
        model: "m",
        home: r.home,
        cwd: r.home,
        worker: "w1",
      },
      { kind: "owner-decision" },
    );
    expect(res.outcome).toBe("applied");
    const calls = r.store.eventsOfKind("ask.call");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.data.outcome).toBe("ok");
    expect(r.store.ownerAsks()).toHaveLength(0);
  });
});
