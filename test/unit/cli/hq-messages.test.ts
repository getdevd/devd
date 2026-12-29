import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LATEST_SCHEMA_VERSION, Store } from "../../../src/core/store.ts";
import { HQ_PROTOCOL } from "../../../src/core/version.ts";
import type { Transport, TransportError } from "../../../src/remote/transport.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { fakeTransport, ran } from "../../helpers/fake-transport.ts";
import { HQ_SSH, HqWorld, homeWith, run, SESSION_ENV, SID } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const PROMPT = JSON.stringify({ session_id: SID, prompt: "hello" });
const FRESH = JSON.stringify({ stop_hook_active: false });

/** A worker: a home whose config says how to reach HQ. */
const workerHome = () => homeWith({ hq: HQ_SSH });
const down: TransportError = { kind: "unreachable", detail: "no route" };

describe("messages on a worker go to HQ", () => {
  const COMMANDS: readonly (readonly string[])[] = [
    ["inbox", "--peek"],
    ["ack", "1"],
    ["messages", SID],
    ["tell", "tl:devd", "hi"],
    ["ask", "tl:devd", "q"],
    ["answer", "1", "yes"],
  ];

  for (const args of COMMANDS) {
    test(`${args[0]} sends one HQ call with the caller's variables and prints HQ's output`, async () => {
      const home = workerHome();
      const argv = [
        ...[
          "sh",
          "-c",
          'PATH="$HOME/.local/bin:$PATH"; IFS= read -r DEVD_SESSION_SECRET && export DEVD_SESSION_SECRET && exec "$@"',
          "sh",
        ],
        "env",
        ...Object.entries(SESSION_ENV)
          .filter(([k]) => k !== "DEVD_SESSION_SECRET")
          .map(([k, v]) => `${k}=${v}`),
        `DEVD_HQ_PROTOCOL=${HQ_PROTOCOL}`,
        `DEVD_HQ_SCHEMA=${LATEST_SCHEMA_VERSION}`,
        "devd",
        ...args,
      ];
      const ok = fakeTransport([{ machine: "hq", argv, result: ran(0, "from HQ\n") }]);
      const res = await run(args, {
        home,
        clock: new FakeClock(1),
        env: SESSION_ENV,
        transport: ok,
      });
      expect(res).toEqual({ code: 0, out: "from HQ\n", err: "" });
      expect(ok.calls).toHaveLength(1);
      expect(ok.calls[0]?.argv).toEqual(argv);
      // The worker keeps no message: it never opened a store.
      expect(existsSync(join(home, ".devd", "devd.db"))).toBe(false);

      const refused = fakeTransport([
        { machine: "hq", argv, result: ran(1, "", "devd: refused: no message 1\n") },
      ]);
      const bad = await run(args, {
        home,
        clock: new FakeClock(1),
        env: SESSION_ENV,
        transport: refused,
      });
      expect(bad).toEqual({ code: 1, out: "", err: "devd: refused: no message 1\n" });
    });
  }

  test("a path to HQ that fails exits 1 and says why", async () => {
    const t = fakeTransport([]);
    const res = await run(["inbox", "--peek"], {
      home: workerHome(),
      clock: new FakeClock(1),
      env: SESSION_ENV,
      transport: t,
    });
    expect(res.code).toBe(1);
    expect(res.err).toContain("cannot reach HQ");
    expect(t.calls).toHaveLength(1);
  });

  const OFF: readonly [string, () => string, Record<string, string>][] = [
    ["no hq in the config", () => homeWith({}), SESSION_ENV],
    ["no DEVD_SESSION_ID", workerHome, {}],
  ];
  for (const [why, home, env] of OFF) {
    test(`with ${why} the commands make no HQ call and read the local store`, async () => {
      const h = home();
      const t = fakeTransport([]);
      const clock = new FakeClock(1);
      const local = (argv: readonly string[]) =>
        run(argv, { home: h, clock, env: { ...env }, transport: t });
      // Outside a session the caller is the owner; in one, the row must exist locally.
      const target = Object.keys(env).length === 0 ? "owner" : SID;
      const store = Store.open(join(h, ".devd", "devd.db"), clock);
      if (!store.ok) throw new Error("no store");
      if (target !== "owner")
        store.value.insertSession({
          session_id: SID,
          name: "eng:MOX-1",
          role: "engineer",
          card_id: "MOX-1",
          project: "devd",
          machine: "hq",
          runtime: "claude",
          handle: SID,
          cwd: "/w",
          status: "running",
          started_at: 1,
        });
      store.value.addMessage({
        kind: "owner-line",
        type: "message",
        from: "owner",
        to: target,
        text: "local one",
      });
      store.value.close();
      const inbox = await local(["inbox", "--peek"]);
      expect(inbox.code).toBe(0);
      expect(inbox.out).toContain("local one");
      expect((await local(["ack", "1"])).out).toBe("acked 1\n");
      expect((await local(["messages", target])).out).toContain("[acked]");
      expect(t.calls).toHaveLength(0);
    });
  }
});

describe("round trip through a real HQ store", () => {
  test("worker inbox forwards the verified continuation with pending messages", async () => {
    const clock = new FakeClock(1_000);
    const hq = new HqWorld(clock);
    hq.store((s) => {
      s.setSessionSecretHash(SID, hashSessionSecret(SESSION_ENV.DEVD_SESSION_SECRET));
      s.recordSessionExit(SID, "stop");
      s.markSessionResumed(SID, {}, { actor: "owner", instruction: "continue" });
      s.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "owner",
        to: "eng:MOX-1",
        text: "stop",
      });
    });
    const result = await run(["inbox", "--peek"], {
      home: workerHome(),
      clock,
      env: SESSION_ENV,
      transport: hq,
    });
    expect(result.code).toBe(0);
    expect(result.out).toContain("stop");
    expect(result.out).toContain("Current resume instruction (verified caller owner): continue");
    expect(hq.store((s) => s.pendingMessages(["eng:MOX-1"]))).toHaveLength(1);
  });

  test("a tell stored on HQ is listed and acked from the worker, and a body keeps its bytes", async () => {
    const clock = new FakeClock(1_000);
    const hq = new HqWorld(clock);
    const home = workerHome();
    const worker = (argv: readonly string[]) =>
      run(argv, { home, clock, env: SESSION_ENV, transport: hq });
    const id = hq.tell("answer for you");
    expect((await worker(["inbox", "--peek"])).out).toContain("answer for you");
    expect(await worker(["ack", String(id)])).toMatchObject({ code: 0, out: `acked ${id}\n` });
    expect((await worker(["messages", SID])).out).toContain("[acked]");
    expect(hq.store((s) => s.pendingMessages(["eng:MOX-1"]))).toEqual([]);

    const body = `it's a "test" $(echo hi) ; x\nsecond line`;
    const sent = await worker(["tell", "tl:devd", body]);
    expect(sent.code).toBe(0);
    const stored = hq.store((s) => s.messagesOf(["tl:devd"]));
    expect(stored.map((m) => [m.from_addr, m.text])).toEqual([[SID, body]]);
    expect(sent.out).toBe(`queued ${stored[0]?.id}\n`);
  });
});

describe("prompt hook on a worker", () => {
  test("remote TL prompts record observed wakes without injecting or acking", async () => {
    const clock = new FakeClock(1_000);
    const hq = new HqWorld(clock);
    const tl = "22222222-2222-4222-8222-222222222222";
    hq.store((s) =>
      s.insertSession({
        session_id: tl,
        name: "tl:devd",
        role: "tl",
        card_id: null,
        project: "devd",
        machine: "w1",
        runtime: "claude",
        handle: tl,
        cwd: "/w",
        status: "running",
        started_at: 1,
      }),
    );
    const env = { ...SESSION_ENV, DEVD_SESSION_ID: tl, DEVD_ROLE: "tl" };
    const prompt = () =>
      run(["hook", "UserPromptSubmit"], {
        home: workerHome(),
        clock,
        env,
        transport: hq,
        stdin: JSON.stringify({ session_id: tl, prompt: "continue" }),
      });
    expect((await prompt()).out).toBe("");
    expect(hq.store((s) => s.wakeCounts(0))).toEqual([{ cause: "none", count: 1 }]);
    hq.tell("pending", "tl:devd");
    // The hook lists the pending message and acks none.
    expect((await prompt()).out).toContain("pending");
    expect(hq.store((s) => s.wakeCounts(0))).toEqual([
      { cause: "none", count: 1 },
      { cause: "owner", count: 1 },
    ]);
    expect(hq.store((s) => s.pendingMessages(["tl:devd"]))).toHaveLength(1);
  });

  test("reports prompt state without injecting or acking HQ messages", async () => {
    const clock = new FakeClock(1_000);
    const hq = new HqWorld(clock);
    hq.tell("look at this");
    hq.store((s) => s.setIdleSince(SID, 500));
    const res = await run(["hook", "UserPromptSubmit"], {
      home: workerHome(),
      clock,
      env: SESSION_ENV,
      transport: hq,
      stdin: PROMPT,
    });
    const pending = hq.store((s) => s.pendingMessages(["eng:MOX-1"]));
    expect(pending).toHaveLength(1);
    expect(res.code).toBe(0);
    expect(res.out).toBe("");
    expect(pending[0]?.acked_at).toBeNull();
    // HQ clears the idle mark in the same single call.
    expect(hq.calls).toHaveLength(1);
    expect(hq.row()?.idle_since).toBeNull();
  });

  test("leaves HQ messages pending when the local store cannot open", async () => {
    const clock = new FakeClock(1_000);
    const hq = new HqWorld(clock);
    hq.tell("still shown");
    // A path below a regular file cannot be a database, on any machine.
    const file = join(tempDir(), "plain-file");
    writeFileSync(file, "x");
    const dbPath = join(file, "devd.db");
    expect(Store.open(dbPath, clock).ok).toBe(false);
    const res = await run(["hook", "UserPromptSubmit"], {
      home: homeWith({ hq: HQ_SSH, db_path: dbPath }),
      clock,
      env: SESSION_ENV,
      transport: hq,
      stdin: PROMPT,
    });
    expect(res.code).toBe(0);
    expect(res.out).toBe("");
    expect(hq.store((s) => s.pendingMessages(["eng:MOX-1"]).map((m) => m.text))).toEqual([
      "still shown",
    ]);
  });

  test("prints nothing and returns 0 when HQ does not answer in 5 s", async () => {
    const clock = new FakeClock(1_000);
    const hq = new HqWorld(clock);
    hq.tell("never seen");
    hq.failIf = (c) => ({ kind: "timeout", timeoutMs: c.opts.timeoutMs });
    const res = await run(["hook", "UserPromptSubmit"], {
      home: workerHome(),
      clock,
      env: SESSION_ENV,
      transport: hq,
      stdin: PROMPT,
    });
    expect(res).toEqual({ code: 0, out: "", err: "" });
    expect(hq.calls).toHaveLength(1);
    expect(hq.calls[0]?.opts.timeoutMs).toBe(5_000);
  });

  test("prints nothing when the transport throws", async () => {
    const throwing: Transport = {
      exec: async () => {
        throw new Error("boom");
      },
    };
    const res = await run(["hook", "UserPromptSubmit"], {
      home: workerHome(),
      clock: new FakeClock(1),
      env: SESSION_ENV,
      transport: throwing,
      stdin: PROMPT,
    });
    expect(res).toEqual({ code: 0, out: "", err: "" });
  });
});

/** A clock that runs `onSleep` at each sleep, so a message can arrive while the hook waits. */
class ScriptedClock extends FakeClock {
  sleeps = 0;
  readonly #onSleep: (n: number) => void;
  constructor(start: number, onSleep: (n: number) => void) {
    super(start);
    this.#onSleep = onSleep;
  }
  override sleep(ms: number): Promise<void> {
    this.#onSleep(++this.sleeps);
    return super.sleep(ms);
  }
}

function stopWorld(onSleep: (n: number, hq: HqWorld) => void) {
  let hq: HqWorld | undefined;
  const clock = new ScriptedClock(1_000_000, (n) => {
    if (hq !== undefined) onSleep(n, hq);
  });
  hq = new HqWorld(clock);
  const world = hq;
  // These cases test the wait, not the nudge: an outcome in the attempt ends the nudge.
  world.store((s) => s.appendEvent("card.done", { session: SID, card: "MOX-1" }));
  const stop = (stdin = FRESH) =>
    run(["hook", "Stop"], {
      home: workerHome(),
      clock,
      env: SESSION_ENV,
      transport: world,
      stdin,
    });
  return { hq: world, clock, stop };
}

describe("Stop hook on a worker", () => {
  test("reports idle once without delivering a pending message or holding the turn", async () => {
    const w = stopWorld(() => {});
    w.hq.tell("pending");
    w.hq.store((s) => s.setBlocksInRow(SID, 3));
    const start = w.clock.now();
    const result = await w.stop();
    expect(result).toEqual({ code: 0, out: "", err: "" });
    expect(w.clock.now()).toBe(start);
    expect(w.hq.checks()).toHaveLength(0);
    expect(w.hq.changes()).toHaveLength(1);
    expect(w.hq.changes()[0]?.argv).toContain("DEVD_HQ_STATE=idle");
    expect(w.hq.row()).toMatchObject({ status: "running", blocks_in_row: 3, idle_since: start });
    expect(w.hq.store((s) => s.pendingMessages(["eng:MOX-1"]).map((m) => m.text))).toEqual([
      "pending",
    ]);
  });

  test("an unreachable HQ leaves its state and pending messages unchanged", async () => {
    const w = stopWorld(() => {});
    w.hq.tell("pending");
    w.hq.failIf = () => down;
    const before = w.hq.row();
    const result = await w.stop();
    expect(result).toEqual({ code: 0, out: "", err: "" });
    expect(w.hq.row()).toEqual(before);
    expect(w.hq.store((s) => s.pendingMessages(["eng:MOX-1"]))).toHaveLength(1);
    expect(w.hq.calls).toHaveLength(1);
  });

  test("a bad session secret cannot change HQ state or consume messages", async () => {
    const clock = new FakeClock(1_000);
    const hq = new HqWorld(clock);
    hq.tell("private");
    const before = hq.row();
    const res = await run(["hook", "Stop"], {
      home: workerHome(),
      clock,
      env: { ...SESSION_ENV, DEVD_SESSION_SECRET: "wrong" },
      transport: hq,
    });
    expect(res.out).toBe("");
    expect(hq.row()).toEqual(before);
    expect(hq.store((s) => s.pendingMessages(["eng:MOX-1"]))).toHaveLength(1);
  });
});
