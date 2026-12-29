// Gate time, same load: branch 328.6 s, main 332.5 s.
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { typeIntoRow } from "../../../src/cli/pane-typing.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { sessionsLock } from "../../../src/sessions/spawn.ts";
import { HQ_TOP, hqAmbiguousDraft, hqPane } from "../../helpers/hq-pane-fixture.ts";
import { boxOf, EMPTY, SPINNER } from "../../helpers/pane-fixtures.ts";
import { NO_GIT } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The pointer as the card specifies it, written out rather than built by the code under test. */
const pushPointer = (id: number, sender: string): string =>
  `devd: new message ${id} from ${sender}; run devd inbox`;

const NOW = 1_000_000_000;
const TL = "00000000-0000-4000-8000-000000000002";
const EM = "00000000-0000-4000-8000-000000000001";
const ENG = "00000000-0000-4000-8000-000000000003";
const ROLE: Record<Kind, string> = { em: "em-caller", tl: "tl:caller", engineer: "eng:C-1" };
const CALLER = "00000000-0000-4000-8000-000000000009";
const unexpected = async (): Promise<never> => {
  throw new Error("not scripted");
};

type Kind = "tl" | "em" | "engineer";

function setup(opts: { noRecover?: boolean; caller?: Kind } = {}) {
  const home = tempDir("devd-tell-idle-push-");
  mkdirSync(join(home, ".devd", "waits"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-sonnet-5-5",
      projects: { devd: { repo: "/r/o/devd" } },
    }),
  );
  const clock = new FakeClock(NOW);
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const pane = {
    busy: false,
    box: "",
    decorated: false,
    fail: false,
    capture: "",
    toolRunning: false,
  };
  const keyCalls: unknown[] = [];
  const warnings: string[] = [];
  const typed: { target: string; text: string }[] = [];
  const runner: SessionRunner = {
    start: unexpected,
    usage: async () => ok(null),
    buckets: async () => ok(null),
    idle: unexpected,
    machineSessions: unexpected,
    outsideWork: unexpected,
    detach: unexpected,
    once: unexpected,
    resume: unexpected,
    stop: unexpected,
    status: async () => ok("running"),
    activity: async () => ok({ quiet_s: 0, tool_running: pane.toolRunning }),
    pane: async () => {
      if (pane.capture !== "") return ok(pane.capture);
      const text = pane.busy ? SPINNER : pane.box === "" ? EMPTY : boxOf(pane.box);
      if (!pane.decorated) return ok(text);
      const captured = hqPane(pane.box);
      return ok(pane.busy ? `${captured}\nesc to interrupt` : captured);
    },
    sendKeys: async (ref, key) => {
      keyCalls.push(key);
      if (pane.fail) return err({ kind: "pane-failed", detail: "fake failure" });
      const keys = key;
      if (typeof keys === "object") {
        pane.box = keys.text;
        typed.push({ target: ref.sessionId, text: keys.text });
      } else if (keys === "Enter") pane.box = "";
      return ok(undefined);
    },
  };
  const add = (
    id: string,
    name: string,
    role: Kind,
    idle: boolean,
    status: "running" | "gone" = "running",
  ) => {
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: role === "engineer" ? "A-1" : null,
      project: role === "em" ? null : "devd",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: tempDir(),
      status,
      started_at: NOW - 1000,
    });
    if (idle) store.setIdleSince(id, NOW);
  };
  const callerKind = opts.caller ?? "em";
  add(
    CALLER,
    callerKind === "em" ? "em-caller" : callerKind === "tl" ? "tl:caller" : "eng:C-1",
    callerKind,
    false,
  );
  store.setSessionSecretHash(CALLER, hashSessionSecret("s"));
  const deps = (): CliDeps & { outText: () => string } => {
    let out = "";
    return {
      clock,
      env: { HOME: home, DEVD_SESSION_ID: CALLER, DEVD_SESSION_SECRET: "s" },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (text) => warnings.push(text),
      which: () => null,
      tracker: () => {
        throw new Error("not used");
      },
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: () => NO_GIT,
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => "",
      ...(opts.noRecover === true ? { noRecover: true } : {}),
      outText: () => out,
    };
  };
  const tell = async (to: string, text: string, verb: "tell" | "ask" = "tell") => {
    const d = deps();
    const code = await main([verb, to, text], d);
    return { code, out: d.outText() };
  };
  const pass = (_name: string) => tickPass(deps(), {}, lifecycle, main);
  const lifecycle = {
    store,
    runner,
    clock,
    lockDir: join(home, ".devd", "locks"),
    rolesDir: tempDir(),
    waitsDir: join(home, ".devd", "waits"),
    typeInto: async (
      row: Parameters<typeof typeIntoRow>[3],
      text: string,
      onSubmitted?: () => void,
    ) => {
      const result = await typeIntoRow(deps(), store, runner, row, [], [], text, onSubmitted);
      return result === null ? null : "pane refused";
    },
  };
  const waitLock = (id: string) =>
    writeFileSync(
      join(home, ".devd", "waits", `${id}.lock`),
      JSON.stringify({ pid: process.pid, token: "t" }),
    );
  const hold = async (): Promise<() => void> => {
    const lock = await sessionsLock({ lockDir: join(home, ".devd", "locks"), clock });
    if (!lock.ok) throw new Error("no lock");
    return () => lock.value.release();
  };
  return {
    store,
    pane,
    typed,
    keys: keyCalls,
    warnings,
    add,
    tell,
    pass,
    waitLock,
    hold,
    clock,
    home,
  };
}

const target = (t: ReturnType<typeof setup>, kind: Kind, idle = true) => {
  const id = kind === "tl" ? TL : kind === "em" ? EM : ENG;
  const name = kind === "tl" ? "tl:devd" : kind === "em" ? "em" : "eng:A-1";
  t.add(id, name, kind, idle);
  return { id, name };
};

describe("tick types pending pointers into an idle EM or TL", () => {
  test("a missing idle event does not hide an accepting pane behind a background process", async () => {
    const kinds: Kind[] = ["tl", "em"];
    for (const kind of kinds) {
      const t = setup();
      const { id, name } = target(t, kind, false);
      t.pane.toolRunning = true;
      t.pane.decorated = true;
      await t.tell(name, "reply ready while background work continues");
      await t.pass(name);
      expect(t.typed.map((p) => p.target)).toEqual([id]);
      expect(t.store.getSession(id)?.idle_since).toBeNull();
      await t.pass(name);
      expect(t.typed).toHaveLength(1);
    }
  });

  test("without an idle event, busy panes, drafts and explicit readers stay protected", async () => {
    for (const blocked of ["busy", "draft", "reader"]) {
      const t = setup();
      target(t, "tl", false);
      t.pane.toolRunning = true;
      if (blocked === "busy") t.pane.busy = true;
      if (blocked === "draft") t.pane.box = "run devd inbox";
      if (blocked === "reader") t.waitLock(TL);
      await t.tell("tl:devd", "keep pending until the pane can accept it");
      await t.pass("tl:devd");
      expect(t.keys).toEqual([]);
      expect(t.store.pendingMessages(["tl:devd", TL])).toHaveLength(1);
      expect(t.warnings).toEqual([]);
      if (blocked === "busy") {
        t.pane.busy = false;
        await t.pass("tl:devd");
        expect(t.typed).toHaveLength(1);
      }
    }
  });

  test.each([true, false])(
    "ambiguous multiline draft receives no keys, plain top=%s",
    async (plainTop) => {
      for (const gap of ["", "\n \n", "neutral continuation\n", "  neutral continuation\n"]) {
        const t = setup();
        target(t, "tl");
        t.pane.capture = hqAmbiguousDraft(plainTop, gap);
        await t.tell("tl:devd", "must not replace draft");
        const message = t.store.pendingMessages(["tl:devd", TL])[0];
        if (message === undefined) throw new Error("missing message");
        await t.pass("tl:devd");
        expect(t.keys).toEqual([]);
        expect(t.typed).toEqual([]);
        expect(t.store.pendingMessages(["tl:devd", TL]).map((m) => m.id)).toEqual([message.id]);
        expect(t.store.getMessage(message.id)?.acked_at).toBeNull();
        expect(t.store.eventsOfKind("message.pointer-pushed")).toEqual([]);
      }
    },
  );

  test("decorated prompt delivers once, retries failure, and protects a draft", async () => {
    const t = setup();
    target(t, "tl");
    t.pane.decorated = true;
    await t.tell("tl:devd", "queued message");
    const message = t.store.pendingMessages(["tl:devd", TL])[0];
    expect(message).toBeDefined();
    if (message === undefined) throw new Error("missing message");
    t.pane.busy = true;
    await t.pass("tl:devd");
    expect(t.keys).toEqual([]);
    expect(t.store.pendingMessages(["tl:devd", TL])).toHaveLength(1);
    t.pane.busy = false;
    t.pane.box = `my real draft\n${HQ_TOP}\n❯ `;
    await t.pass("tl:devd");
    expect(t.keys).toEqual([]);
    expect(t.store.pendingMessages(["tl:devd", TL])).toHaveLength(1);
    t.pane.box = "";
    t.pane.fail = true;
    await t.pass("tl:devd");
    expect(t.keys).toHaveLength(1);
    expect(t.store.pendingMessages(["tl:devd", TL])).toHaveLength(1);
    t.pane.fail = false;
    await t.pass("tl:devd");
    expect(t.typed).toEqual([{ target: TL, text: pushPointer(message.id ?? 0, "em-caller") }]);
    expect(t.store.getMessage(message.id ?? 0)?.acked_at).toBeNull();
    expect(t.store.eventsOfKind("message.pointer-pushed").map((e) => e.data.message)).toEqual([
      message.id,
    ]);
    await t.pass("tl:devd");
    expect(t.typed).toHaveLength(1);
    expect(t.store.pendingMessages(["tl:devd", TL]).map((m) => m.id)).toEqual([message.id]);
    expect(t.store.ackMessages([message.id ?? 0], ["tl:devd", TL]).ok).toBe(true);
    expect(t.store.pendingMessages(["tl:devd", TL])).toHaveLength(0);
  });

  test("a TL row: tell stores, then tick types once", async () => {
    const t = setup();
    const { id } = target(t, "tl");
    const text = "unique text 7c1e for the idle push";
    const start = t.clock.now();
    const res = await t.tell("tl:devd", text);
    expect(res.code).toBe(0);
    const msg = t.store.pendingMessages(["tl:devd", TL])[0];
    expect(t.typed).toEqual([]);
    await t.pass("tl:devd");
    expect(t.typed).toEqual([{ target: id, text: pushPointer(msg?.id ?? 0, "em-caller") }]);
    expect(t.clock.now() - start).toBeLessThan(15_000);
    expect(t.store.getMessage(msg?.id ?? 0)?.acked_at).toBeNull();
    await t.pass("tl:devd");
    expect(t.typed).toHaveLength(1);
  });

  test("another holder owns the sessions lock: tick waits until it is released", async () => {
    const t = setup();
    target(t, "tl");
    const release = await t.hold();
    try {
      const res = await t.tell("tl:devd", "locked");
      expect(res.code).toBe(0);
      await t.pass("tl:devd");
      expect(t.typed).toHaveLength(0);
    } finally {
      release();
    }
    await t.pass("tl:devd");
    expect(t.typed).toHaveLength(1);
  });

  test("noRecover on tell does not prevent later tick delivery", async () => {
    const t = setup({ noRecover: true });
    target(t, "tl");
    const res = await t.tell("tl:devd", "no recover");
    expect(res.code).toBe(0);
    expect(t.typed).toHaveLength(0);
    await t.pass("tl:devd");
    expect(t.typed).toHaveLength(1);
  });

  const callerCases: [Kind, Kind, string][] = [
    ["em", "tl", "tl:devd"],
    ["engineer", "tl", "tl:devd"],
    ["tl", "em", "em"],
    ["engineer", "em", EM],
  ];
  test.each(callerCases)(
    "a %s caller tells a %s row: one typing of its own pointer",
    async (caller, kind, to) => {
      const t = setup({ caller });
      target(t, kind);
      // A lead reaches its parent only by a question.
      const res = await t.tell(to, "from a caller", caller === "tl" ? "ask" : "tell");
      expect(res.code).toBe(0);
      const msg = t.store.pendingMessages([to, kind === "tl" ? TL : EM])[0];
      expect(msg).toBeDefined();
      expect(t.typed).toEqual([]);
      await t.pass(to);
      expect(t.typed).toEqual([
        { target: kind === "tl" ? TL : EM, text: pushPointer(msg?.id ?? 0, ROLE[caller]) },
      ]);
    },
  );

  test("a poll message to an idle TL is typed once by one pass", async () => {
    const t = setup();
    target(t, "tl");
    const id = t.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "poll",
      to: "tl:devd",
      text: "p",
    });
    await t.pass("tl:devd");
    expect(t.typed).toEqual([{ target: TL, text: pushPointer(id, "poll") }]);
  });

  test("a running wait: nothing typed, the message stays pending", async () => {
    const t = setup();
    const { id } = target(t, "tl");
    t.waitLock(id);
    const res = await t.tell("tl:devd", "waiting");
    expect(res.code).toBe(0);
    await t.pass("tl:devd");
    expect(t.typed).toEqual([]);
    expect(t.store.pendingMessages(["tl:devd", id])).toHaveLength(1);
  });

  test("a busy pane: queued, nothing typed; the next pass types once when idle", async () => {
    const t = setup();
    target(t, "tl");
    t.pane.busy = true;
    const res = await t.tell("tl:devd", "busy");
    expect(res.code).toBe(0);
    expect(res.out).toContain("queued");
    await t.pass("tl:devd");
    expect(t.typed).toEqual([]);
    t.pane.busy = false;
    await t.pass("tl:devd");
    expect(t.typed).toHaveLength(1);
  });

  test("tell does not type to an Engineer; gone rows and settled asks get no pointer", async () => {
    const t = setup();
    target(t, "engineer");
    expect((await t.tell("eng:A-1", "to an engineer")).code).toBe(0);
    expect(t.typed).toEqual([]);

    const gone = setup();
    gone.add(TL, "tl:devd", "tl", true, "gone");
    await gone.tell("tl:devd", "to a gone TL");
    await gone.pass("tl:devd");
    expect(gone.typed).toEqual([]);

    const settled = setup();
    target(settled, "tl");
    const ask = settled.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "tl:devd",
      text: "q",
    });
    settled.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "auto:tl:devd",
      to: "em",
      text: "a",
    });
    expect(settled.store.hasAutoReply(ask)).toBe(true);
    await settled.pass("tl:devd");
    expect(settled.typed).toEqual([]);
  });

  test("the typed text is the pointer only, under 400 characters, for a 5000-character text", async () => {
    const t = setup();
    target(t, "tl");
    const long = "x".repeat(5000);
    await t.tell("tl:devd", long);
    await t.pass("tl:devd");
    expect(t.typed).toHaveLength(1);
    const text = t.typed[0]?.text ?? "";
    const id = t.store.pendingMessages(["tl:devd", TL])[0]?.id ?? 0;
    expect(text).toBe(pushPointer(id, "em-caller"));
    expect(text).toMatch(/^devd: new message [0-9]+ from [^ ]+; run devd inbox$/);
    expect(text).not.toContain("xxxx");
    expect(text.length).toBeLessThan(400);
  });
});
