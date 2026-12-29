import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import * as messages from "../../../src/cli/messages.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRef, SessionRunner } from "../../../src/sessions/runner.ts";
import { sessionsLock } from "../../../src/sessions/spawn.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import * as box from "../../helpers/pane-fixtures.ts";
import { sendOnly } from "../../helpers/send-only-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const TLQ = "11111111-1111-4111-8111-111111111111";
const TLP = "22222222-2222-4222-8222-222222222222";
const ENGP = "33333333-3333-4333-8333-333333333333";
const NOPROJ = "44444444-4444-4444-8444-444444444444";
const EMP = "55555555-5555-4555-8555-555555555555";

const row = (over: Partial<NewSession>): NewSession => ({
  session_id: ENGP,
  name: "eng:A-1",
  role: "engineer",
  card_id: "A-1",
  project: "P",
  machine: "hq",
  runtime: "claude",
  handle: "h",
  cwd: "/w",
  status: "running",
  started_at: 1_000,
  ...over,
});

// The TL of Q is created before the TL of P, so a first-match choice is wrong.
const ROWS = [
  row({ session_id: TLQ, name: "tl:Q", role: "tl", card_id: null, project: "Q" }),
  row({ session_id: TLP, name: "tl:P", role: "tl", card_id: null, project: "P" }),
  row({}),
  row({ session_id: EMP, name: "em", role: "em", card_id: null, project: null }),
  row({ session_id: NOPROJ, name: "eng:A-2", card_id: "A-2", project: null }),
];

type SetupOpts = {
  transport?: boolean;
  emIdle?: boolean;
  throwOnKeys?: boolean;
  failDetach?: boolean;
  holdEnters?: boolean;
  clock?: FakeClock;
};

function setup(opts: SetupOpts = {}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
      projects: { Q: { repo: "/q" }, P: { repo: "/p" } },
      ...(opts.transport === true ? { owner_push: { transport_url: "http://owner.test" } } : {}),
    }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  for (const r of ROWS) opened.value.insertSession(r);
  if (opts.emIdle === true) opened.value.setIdleSince(EMP, 1);
  opened.value.setIdleSince(TLP, 1);
  opened.value.close();
  mkdirSync(join(home, ".devd", "waits"), { recursive: true });

  const typed: string[] = [];
  const texts: { id: string; text: string }[] = [];
  let attempts = 0;
  let held: string | null = null;
  class Runner {
    async pane() {
      return ok(held === null ? box.EMPTY : box.boxOf(held));
    }
    async activity() {
      return ok({ quiet_s: 0, tool_running: false });
    }
    async sendKeys(ref: SessionRef, keys: "Enter" | { readonly text: string }) {
      attempts++;
      if (opts.throwOnKeys === true) throw new Error("keys failed");
      held = keys === "Enter" ? (opts.holdEnters === true ? held : null) : keys.text;
      if (keys !== "Enter") texts.push({ id: ref.sessionId, text: keys.text });
      typed.push(ref.sessionId);
      return ok(undefined);
    }
    resume = async (): Promise<never> => {
      throw new Error("unexpected resume");
    };
    stop = this.resume;
    status = async () => ok<"running">("running");
    start = this.resume;
    usage = this.resume;
    buckets = this.resume;
    idle = this.resume;
    machineSessions = this.resume;
    outsideWork = this.resume;
    detach = this.resume;
    once = this.resume;
  }
  const runner: SessionRunner = new Runner();
  const delivered: string[] = [];
  const launched: number[] = [];
  let err = "";
  let lastDeps: CliDeps;

  async function run(
    kind: "tell" | "ask",
    to: string,
    session: string | null,
    extra: string[] = [],
  ) {
    let out = "";
    const deps: CliDeps = {
      clock: opts.clock ?? new FakeClock(5_000),
      detachRecovery: (id) => {
        if (opts.failDetach === true) throw new Error("launch failed");
        launched.push(id);
      },
      env: {
        HOME: home,
        ...(session === null
          ? {}
          : { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: session }),
      },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (text) => {
        err += text;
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
    lastDeps = deps;
    // A base without the change has no such export: fail by assertion, not at load.
    expect(messages.askCommandWith).toBeDefined();
    const { askCommandWith, tellCommandWith } = messages;
    const spy = async (_d: CliDeps, _c: string, dest: string) => {
      delivered.push(dest);
    };
    // A push to the owner needs a tag and an EM sender.
    const args = [to, to === "owner" ? "BLOCKED q" : "q", ...extra];
    const code =
      kind === "tell"
        ? await tellCommandWith(spy)(args, deps)
        : await askCommandWith(spy)(args, deps);
    const s = Store.open(dbPath, new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    const names = ROWS.map((r) => r.name).concat(
      ROWS.map((r) => r.session_id),
      ["owner", "em", "tl", "foo"],
    );
    const stored = s.value.messagesOf(names).map((m) => [m.type, m.from_addr, m.to_addr, m.text]);
    s.value.close();
    return { code, out, err, stored, delivered: [...delivered], launched: [...launched] };
  }
  const tick = async () => {
    const opened = Store.open(dbPath, new FakeClock(5_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      await tickPass(
        lastDeps,
        {},
        {
          store: opened.value,
          runner,
          clock: lastDeps.clock,
          lockDir: join(home, ".devd", "locks"),
          rolesDir: home,
          waitsDir: join(home, ".devd", "waits"),
          typeInto: async (target, text) => {
            texts.push({ id: target.session_id, text });
            return null;
          },
        },
        main,
      );
    } finally {
      opened.value.close();
    }
  };
  return {
    run,
    tick,
    typed,
    texts,
    dbPath,
    runner,
    clearPane: () => {
      held = null;
    },
    attempts: () => attempts,
  };
}

const KINDS: ("ask" | "tell")[] = ["ask", "tell"];

describe("devd ask/tell with the bare role tl", () => {
  const ownerClass = (kind: string, to: string) =>
    kind === "ask" && to === "owner"
      ? ["--class", "goal", "--default", "skip"]
      : kind === "tell" && to === "owner"
        ? ["--kind", "owner-finding"]
        : [];
  for (const kind of KINDS) {
    for (const from of [ENGP, TLP]) {
      test(`${kind} from ${from === ENGP ? "an engineer" : "the TL"} of P stores to tl:P`, async () => {
        const r = await setup().run(kind, "tl", from);
        expect(r.code).toBe(0);
        expect(r.stored).toEqual([[kind === "tell" ? "message" : kind, from, "tl:P", "q"]]);
      });
    }

    test(`${kind} handles tl:P without the bare word`, async () => {
      const r = await setup().run(kind, "tl", ENGP);
      expect(r.delivered).toEqual([]);
      if (kind === "tell") expect(r.out).toMatch(/^queued \d+\n$/);
    });

    test(`${kind} is refused with no project or outside a session`, async () => {
      for (const from of [NOPROJ, null]) {
        const r = await setup().run(kind, "tl", from);
        expect(r.code).toBe(1);
        expect(r.out).toBe("refused tl needs a project; use tl:<project>\n");
        expect(r.stored).toEqual([]);
      }
    });

    test(`${kind} to other addresses is unchanged`, async () => {
      for (const to of ["em", "owner", "tl:P", "eng:C-1", TLQ]) {
        const from = ["em", "owner", "eng:C-1"].includes(to) ? EMP : ENGP;
        const r = await setup().run(kind, to, from, ownerClass(kind, to));
        expect(r.code).toBe(0);
        expect(r.stored).toEqual([
          [kind === "tell" ? "message" : kind, from, to, to === "owner" ? "BLOCKED q" : "q"],
        ]);
      }
      const unknown = await setup().run(kind, "tl:unknown", ENGP);
      expect([unknown.code, unknown.out]).toEqual([1, "refused no project named unknown\n"]);
      const foo = await setup().run(kind, "foo", ENGP);
      expect([foo.code, foo.out]).toEqual([1, "refused no role or session foo\n"]);
    });
  }

  test("an explicit pane pointer stays unread and suppresses another automatic pointer", async () => {
    const s = setup();
    const pane = s.runner.pane.bind(s.runner);
    let duringConfirmation = false;
    s.runner.pane = async (...args) => {
      if (s.attempts() >= 2 && !duringConfirmation) {
        duringConfirmation = true;
        await s.tick();
      }
      return pane(...args);
    };
    const result = await s.run("tell", "tl:P", ENGP, ["--pane"]);
    expect(result.code).toBe(0);
    expect(result.out).toBe("typed\n");
    expect(duringConfirmation).toBe(true);
    expect(s.texts).toEqual([
      { id: TLP, text: `devd: new message 1 from eng:A-1; run devd inbox` },
    ]);
    await s.tick();
    await s.tick();
    expect(s.texts).toHaveLength(1);
    const opened = Store.open(s.dbPath, new FakeClock(5_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      expect(opened.value.getMessage(1)?.acked_at).toBeNull();
      expect(opened.value.pendingMessages(["tl:P"]).map((m) => [m.id, m.text])).toEqual([[1, "q"]]);
    } finally {
      opened.value.close();
    }
  });

  test("explicit delivery notices a pointer tick submitted before its lock admission", async () => {
    const clock = new FakeClock(5_000);
    const s = setup({ clock });
    const held = await sessionsLock({ lockDir: join(dirname(s.dbPath), "locks"), clock });
    if (!held.ok) throw new Error(held.error);
    const sleep = clock.sleep.bind(clock);
    let tickDelivered = false;
    clock.sleep = async (ms) => {
      if (!tickDelivered) {
        tickDelivered = true;
        held.value.release();
        await s.tick();
      }
      await sleep(ms);
    };
    try {
      expect((await s.run("tell", "tl:P", ENGP, ["--pane"])).code).toBe(0);
      expect(tickDelivered).toBe(true);
      expect(s.texts).toHaveLength(1);
      expect(s.attempts()).toBe(0);
    } finally {
      held.value.release();
    }
  });

  test("tick cannot send a duplicate while explicit Enter is in flight", async () => {
    const s = setup();
    const send = s.runner.sendKeys.bind(s.runner);
    let inFlight = false;
    s.runner.sendKeys = async (ref, keys) => {
      const result = await send(ref, keys);
      if (keys === "Enter" && !inFlight) {
        inFlight = true;
        await s.tick();
      }
      return result;
    };
    expect((await s.run("tell", "tl:P", ENGP, ["--pane"])).code).toBe(0);
    expect(inFlight).toBe(true);
    expect(s.texts).toHaveLength(1);
    await s.tick();
    expect(s.texts).toHaveLength(1);
  });

  test("failed confirmation after successful Enter reserves the uncertain pointer", async () => {
    const s = setup();
    const pane = s.runner.pane.bind(s.runner);
    let failedConfirmation = false;
    s.runner.pane = async (...args) => {
      if (s.attempts() >= 2 && !failedConfirmation) {
        failedConfirmation = true;
        return err({ kind: "pane-failed", detail: "confirmation transport failed" });
      }
      return pane(...args);
    };
    const result = await s.run("tell", "tl:P", ENGP, ["--pane"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("confirm failed:");
    expect(failedConfirmation).toBe(true);
    await s.tick();
    expect(s.texts).toHaveLength(1);
    const opened = Store.open(s.dbPath, new FakeClock(5_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      expect(opened.value.getMessage(1)?.acked_at).toBeNull();
      expect(opened.value.pendingMessages(["tl:P"]).map((m) => [m.id, m.text])).toEqual([[1, "q"]]);
    } finally {
      opened.value.close();
    }
  });

  test("a definitively held explicit pointer permits tick retry after the pane clears", async () => {
    const s = setup({ holdEnters: true });
    expect((await s.run("tell", "tl:P", ENGP, ["--pane"])).code).toBe(1);
    s.clearPane();
    await s.tick();
    expect(s.texts).toHaveLength(2);
    const opened = Store.open(s.dbPath, new FakeClock(5_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      expect(opened.value.getMessage(1)?.acked_at).toBeNull();
      expect(opened.value.pendingMessages(["tl:P"]).map((m) => [m.id, m.text])).toEqual([[1, "q"]]);
    } finally {
      opened.value.close();
    }
  });

  test.each(KINDS)("%s stores a durable message and tick delivers its pointer", async (kind) => {
    const s = setup({ failDetach: true });
    const result = await s.run(kind, "tl:P", ENGP);
    expect(result.code).toBe(0);
    const id = Number(result.out.match(/^queued (\d+)/)?.[1]);
    expect(id).toBeGreaterThan(0);
    expect(result.stored).toEqual([[kind === "tell" ? "message" : "ask", ENGP, "tl:P", "q"]]);
    expect(result.launched).toEqual([]);
    expect(result.delivered).toEqual([]);
    expect(s.texts).toEqual([]);
    await s.tick();
    expect(s.texts).toEqual([
      { id: TLP, text: `devd: new message ${id} from eng:A-1; run devd inbox` },
    ]);
    await s.tick();
    expect(s.texts).toHaveLength(1);
    const opened = Store.open(s.dbPath, new FakeClock(5_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    expect(opened.value.getMessage(id)?.acked_at).toBeNull();
    opened.value.close();
  });

  test("tell reports a queue write failure without claiming it was queued", async () => {
    const s = setup();
    const db = new Database(s.dbPath);
    db.run(
      "CREATE TRIGGER no_message BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'refused'); END",
    );
    db.close();

    const r = await s.run("tell", "tl:P", ENGP);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toContain("devd tell: queue failed:");
    expect(r.stored).toEqual([]);
    expect(r.launched).toEqual([]);
  });

  test("tell --pane types into the TL of the caller's project", async () => {
    const s = setup();
    const r = await s.run("tell", "tl", ENGP, ["--pane"]);
    expect(r.code).toBe(0);
    expect(r.stored[0]?.[2]).toBe("tl:P");
    expect(s.typed.length).toBeGreaterThan(0);
    expect(new Set(s.typed)).toEqual(new Set([TLP]));
  });
});

describe("devd ask owner with the Telegram push off", () => {
  const ASK = ["--class", "goal", "--default", "skip"];
  const askIds = (dbPath: string) => {
    const s = Store.open(dbPath, new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    const rows = s.value.messagesOf(["owner", "tl:P"]).filter((m) => m.type === "ask");
    s.value.close();
    return rows;
  };

  test("stores the owner ask without typing at once and points the idle em row on the tick", async () => {
    const s = setup({ emIdle: true });
    const r = await s.run("ask", "owner", EMP, ASK);
    expect(r.code).toBe(0);
    const [ask] = askIds(s.dbPath);
    expect(ask).toBeDefined();
    if (!ask) throw new Error("missing owner ask");
    expect(r.out).toContain(String(ask?.id));
    expect(s.texts).toEqual([]);
    expect(s.typed).toEqual([]);
    await s.tick();
    // The tick points the EM at its own ask; the ask stays unacked.
    expect(s.texts.map((t) => t.id)).toEqual([EMP]);
    expect(s.texts[0]?.text).toContain(String(ask.id));
    const opened = Store.open(s.dbPath, new FakeClock(5_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    expect(opened.value.pendingMessages(["owner"]).map((m) => m.id)).toContain(ask?.id);
    opened.value.close();
  });

  test("the owner push with no transport leaves the ask pending", async () => {
    const s = setup({ emIdle: true });
    await s.run("ask", "owner", EMP, ASK);
    const [ask] = askIds(s.dbPath);
    if (!ask) throw new Error("missing owner ask");
    const { pushOwnerMessages } = await import("../../../src/poll/owner-push.ts");
    const opened = Store.open(s.dbPath, new FakeClock(1));
    if (!opened.ok) throw new Error(opened.error.kind);
    const pushed: unknown[] = [];
    await pushOwnerMessages({
      store: opened.value,
      clock: new FakeClock(5_000),
      config: { owner_push: undefined, em: undefined },
      env: {},
      transport: sendOnly(async (m) => {
        pushed.push(m);
        return ok(undefined);
      }),
      lockDir: tempDir(),
      warn: () => {},
    });
    expect(opened.value.pendingMessages(["owner"]).map((m) => m.id)).toContain(ask?.id);
    opened.value.close();
    expect(s.texts).toEqual([]);
    expect(pushed).toEqual([]);
  });

  test("with a Telegram file the em row gets nothing", async () => {
    const s = setup({ emIdle: true, transport: true });
    const r = await s.run("ask", "owner", EMP, ASK);
    expect(r.code).toBe(0);
    expect(r.stored.length).toBe(1);
    expect(s.texts).toEqual([]);
  });

  test("with no idle em row the ask is stored and nothing is typed", async () => {
    const s = setup();
    const r = await s.run("ask", "owner", EMP, ASK);
    expect(r.code).toBe(0);
    expect(r.stored.length).toBe(1);
    expect(s.texts).toEqual([]);
  });

  test("an owner ask does not call the typing transport", async () => {
    const s = setup({ emIdle: true, throwOnKeys: true });
    const r = await s.run("ask", "owner", EMP, ASK);
    expect(r.code).toBe(0);
    expect(r.stored.length).toBe(1);
    expect(s.attempts()).toBe(0);
  });

  test("an ask to another address types no pointer into the em row", async () => {
    const s = setup({ emIdle: true });
    const r = await s.run("ask", "tl:P", ENGP);
    expect(r.code).toBe(0);
    expect(s.texts.filter((t) => t.id === EMP)).toEqual([]);
  });
});
