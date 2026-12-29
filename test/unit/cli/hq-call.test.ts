import { describe, expect, test } from "bun:test";
import { z } from "zod";
import type { HqCall, HqStoreError } from "../../../src/cli/hq-call.ts";
import type { HqOp, HqOps } from "../../../src/cli/hq-ops.ts";
import { type Clock, FakeClock } from "../../../src/core/clock.ts";
import { err, type Result } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import type { TransportError } from "../../../src/remote/transport.ts";
import { ran } from "../../helpers/fake-transport.ts";

/**
 * The code under test is loaded inside each test and checked by assertion, so a base
 * without it fails the test instead of failing to load the file.
 */
async function hqStore(
  call: HqCall,
  clock: Clock,
  ops: HqOps | undefined,
  name: string,
  input: unknown,
): Promise<Result<unknown, HqStoreError>> {
  const mod = await import("../../../src/cli/hq-call.ts");
  expect(mod.hqStore).toBeDefined();
  return mod.hqStore(call, clock, ops, name, input);
}

async function world() {
  const mod = await import("../../helpers/hq-world.ts").catch(() => null);
  expect(mod).not.toBeNull();
  if (mod === null) throw new Error("no hq-world helper");
  return mod;
}

type Answer = Result<RunOutput, TransportError> | "reject";

const OUT = z.strictObject({ n: z.number() });
const op = (idempotent: boolean): HqOp => ({
  idempotent,
  input: z.strictObject({}),
  output: OUT,
  run: () => ({ n: 1 }),
});
const OPS: HqOps = { safe: op(true), unsafe: op(false) };
const GOOD = ran(0, '{"ok":true,"value":{"n":1}}\n');
const unreachable = err<TransportError>({ kind: "unreachable", detail: "no route" });

/** A clock that records each sleep. */
class SleepClock extends FakeClock {
  readonly slept: number[] = [];
  override sleep(ms: number): Promise<void> {
    this.slept.push(ms);
    return super.sleep(ms);
  }
}

/** An `HqCall` that gives the answers in order (the last repeats) and records each call. */
function scripted(...answers: Answer[]) {
  const calls: (readonly string[])[] = [];
  const call: HqCall = async (args) => {
    calls.push(args);
    const a = answers[Math.min(calls.length, answers.length) - 1];
    if (a === undefined || a === "reject") throw new Error("boom");
    return a;
  };
  return { calls, call };
}

async function store(h: ReturnType<typeof scripted>, name = "safe", input: unknown = {}) {
  const clock = new SleepClock(1_000);
  const res = await hqStore(h.call, clock, OPS, name, input);
  return { res, clock };
}

const kindOf = (r: { ok: boolean; error?: { kind: string } }) => (r.ok ? "ok" : r.error?.kind);

describe("hqStore retry", () => {
  test("an idempotent op after unreachable twice then success gives ok in 3 calls", async () => {
    const h = scripted(unreachable, unreachable, GOOD);
    const { res, clock } = await store(h);
    expect(res).toEqual({ ok: true, value: { n: 1 } });
    expect(h.calls).toHaveLength(3);
    expect(clock.slept).toEqual([2_000, 5_000]);
    expect(clock.now()).toBe(1_000 + 7_000);
  });

  test("an idempotent op after four unreachable gives HQ down, retry in 4 calls", async () => {
    const h = scripted(unreachable);
    const { res, clock } = await store(h);
    expect(res).toEqual(err({ kind: "hq-down", message: "HQ down, retry" }));
    expect(h.calls).toHaveLength(4);
    expect(clock.slept).toEqual([2_000, 5_000, 15_000]);
  });

  test("the call is `hq-store <op> <json>` and carries the input", async () => {
    const h = scripted(GOOD);
    await store(h);
    expect(h.calls[0]).toEqual(["hq-store", "safe", "{}"]);
  });

  const NEVER: [string, TransportError][] = [
    ["timeout", { kind: "timeout", timeoutMs: 5 }],
    ["key-rejected", { kind: "key-rejected", detail: "denied" }],
    ["host-key-changed", { kind: "host-key-changed", detail: "changed" }],
  ];
  for (const [name, error] of NEVER) {
    test(`${name} is never retried: 1 call, no sleep`, async () => {
      const h = scripted(err(error));
      const { res, clock } = await store(h);
      expect(res.ok).toBe(false);
      expect(!res.ok && res.error.kind).toBe("transport");
      expect(!res.ok && res.error.kind === "transport" && res.error.cause).toEqual(error);
      expect(h.calls).toHaveLength(1);
      expect(clock.slept).toEqual([]);
    });
  }

  test("a non-idempotent op is not retried: unreachable may follow a lost reply", async () => {
    const h = scripted(unreachable, GOOD);
    const { res, clock } = await store(h, "unsafe");
    expect(!res.ok && res.error.kind).toBe("may-have-run");
    expect(!res.ok && res.error.message).toBe("the HQ call failed and may have run: no route");
    expect(h.calls).toHaveLength(1);
    expect(clock.slept).toEqual([]);
  });
});

describe("hqStore failures resolve to errors", () => {
  const CASES: [string, Answer, string, string?][] = [
    ["exit 1 with empty stdout", ran(1), "failed"],
    ["exit 2 with a message", ran(2, "", "bad input\n"), "failed", "bad input"],
    ["stdout that is not JSON", ran(0, "not json\n"), "bad-reply"],
    ["an envelope with a bad ok", ran(0, '{"ok":"yes"}\n'), "bad-reply"],
    ["a refusal", ran(0, '{"ok":false,"reason":"r"}\n'), "refused", "r"],
    ["a value the output schema rejects", ran(0, '{"ok":true,"value":{"n":"x"}}\n'), "bad-reply"],
    ["two envelope lines", ran(0, `${'{"ok":true,"value":{"n":1}}\n'.repeat(2)}`), "bad-reply"],
    ["an envelope and then garbage", ran(0, '{"ok":true,"value":{"n":1}}\ngarbage\n'), "bad-reply"],
    ["ok with no value", ran(0, '{"ok":true}\n'), "bad-reply"],
    ["not ok with no reason", ran(0, '{"ok":false}\n'), "bad-reply"],
    ["an array", ran(0, "[1]\n"), "bad-reply"],
    ["a rejected HqCall promise", "reject", "transport", "boom"],
  ];
  for (const [name, answer, kind, text] of CASES) {
    test(`${name} gives ${kind}`, async () => {
      const h = scripted(answer);
      const { res, clock } = await store(h);
      expect(res.ok).toBe(false);
      expect(kindOf(res)).toBe(kind);
      if (text !== undefined) expect(res.ok ? "" : res.error.message).toContain(text);
      expect(h.calls).toHaveLength(1);
      expect(clock.slept).toEqual([]);
    });
  }

  test("an output schema that throws gives bad-reply and the promise resolves", async () => {
    const ops: HqOps = {
      odd: {
        idempotent: true,
        input: z.strictObject({}),
        output: z.unknown().transform(() => {
          throw new Error("transform failed");
        }),
        run: () => null,
      },
    };
    const res = await hqStore(scripted(GOOD).call, new FakeClock(1), ops, "odd", {});
    expect(kindOf(res)).toBe("bad-reply");
    expect(!res.ok && res.error.message).toContain("transform failed");
  });

  test("the parsed input goes on the wire: defaults are filled and unknown keys dropped", async () => {
    const ops: HqOps = {
      odd: {
        idempotent: true,
        input: z.object({ n: z.number().default(3) }),
        output: z.unknown(),
        run: () => null,
      },
    };
    const h = scripted(ran(0, '{"ok":true,"value":null}\n'));
    const res = await hqStore(h.call, new FakeClock(1), ops, "odd", { extra: 1 });
    expect(res.ok).toBe(true);
    expect(h.calls[0]).toEqual(["hq-store", "odd", '{"n":3}']);
  });

  test("a value that fits is returned as the schema parsed it", async () => {
    const { res } = await store(scripted(ran(0, '{"ok":true,"value":{"n":7}}\n')));
    expect(res).toEqual({ ok: true, value: { n: 7 } });
  });
});

describe("hqStore input and names", () => {
  for (const name of ["nope", "toString", "constructor", "__proto__"]) {
    test(`the name ${name} is unknown: no call and no sleep`, async () => {
      const h = scripted(GOOD);
      const { res, clock } = await store(h, name);
      expect(kindOf(res)).toBe("unknown-op");
      expect(h.calls).toHaveLength(0);
      expect(clock.slept).toEqual([]);
    });
  }

  test("an unknown name is also unknown against the shipped table", async () => {
    const h = scripted(GOOD);
    const res = await hqStore(h.call, new FakeClock(1), undefined, "toString", {});
    expect(kindOf(res)).toBe("unknown-op");
    expect(h.calls).toHaveLength(0);
  });

  test("input the schema rejects is bad-input: no call, no sleep", async () => {
    const h = scripted(GOOD);
    const { res, clock } = await store(h, "safe", { x: 1 });
    expect(kindOf(res)).toBe("bad-input");
    expect(h.calls).toHaveLength(0);
    expect(clock.slept).toEqual([]);
  });
});

describe("hqStore against the real verb on a fake HQ", () => {
  const newWorld = async () => {
    const w = await world();
    return { w, hq: new w.HqWorld(new FakeClock(1_000)) };
  };

  test("ping returns the session id of the caller", async () => {
    const { w, hq } = await newWorld();
    const res = await hqStore(w.workerCall(hq), hq.clock, w.TEST_HQ_OPS, "ping", {});
    expect(res).toEqual({ ok: true, value: { session_id: w.SID } });
    expect(hq.calls).toHaveLength(1);
  });

  test("a store-changing op changes HQ once, and the value is what the router printed", async () => {
    const { w, hq } = await newWorld();
    const res = await hqStore(w.workerCall(hq), hq.clock, w.TEST_HQ_OPS, "testTell", { text: "x" });
    const rows = hq.store((s) => s.messagesOf(["tl:devd"]));
    expect(rows.map((m) => [m.from_addr, m.text])).toEqual([[w.SID, "x"]]);
    expect(res).toEqual({ ok: true, value: { id: rows[0]?.id, caller: w.SID } });
    expect(hq.replies).toHaveLength(1);
    expect(res.ok && res.value).toEqual(JSON.parse(hq.replies[0] ?? "null").value);
  });

  test("input with a missing field is bad-input and makes no call", async () => {
    const { w, hq } = await newWorld();
    const res = await hqStore(w.workerCall(hq), hq.clock, w.TEST_HQ_OPS, "testTell", {});
    expect(kindOf(res)).toBe("bad-input");
    expect(hq.calls).toHaveLength(0);
    expect(hq.clock.now()).toBe(1_000);
  });

  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const UNENCODABLE: [string, unknown, z.ZodType][] = [
    ["a BigInt", 1n, z.bigint()],
    ["a circular object", cyclic, z.any()],
    ["undefined", undefined, z.undefined()],
  ];
  for (const [name, input, schema] of UNENCODABLE) {
    test(`${name} that the schema accepts is bad-input: no call, the promise resolves`, async () => {
      const { w, hq } = await newWorld();
      const ops: HqOps = {
        odd: { idempotent: true, input: schema, output: z.unknown(), run: () => null },
      };
      const res = await hqStore(w.workerCall(hq), hq.clock, ops, "odd", input);
      expect(kindOf(res)).toBe("bad-input");
      expect(hq.calls).toHaveLength(0);
      expect(hq.clock.now()).toBe(1_000);
    });
  }

  test("a handler that throws on HQ comes back as refused", async () => {
    const { w, hq } = await newWorld();
    const res = await hqStore(w.workerCall(hq), hq.clock, w.TEST_HQ_OPS, "testFail", {});
    expect(!res.ok && res.error).toEqual({
      kind: "refused",
      message: "the op failed on purpose",
    });
  });

  test("a lost reply to a non-idempotent op: 1 call, HQ changed once, may have run", async () => {
    const { w, hq } = await newWorld();
    hq.loseReplyIf = () => ({ kind: "unreachable", detail: "connection lost" });
    const res = await hqStore(w.workerCall(hq), hq.clock, w.TEST_HQ_OPS, "testTell", {
      text: "once",
    });
    expect(!res.ok && res.error.kind).toBe("may-have-run");
    expect(!res.ok && res.error.message).toContain("may have run");
    expect(hq.calls).toHaveLength(1);
    expect(hq.store((s) => s.messagesOf(["tl:devd"]))).toHaveLength(1);
    expect(hq.clock.now()).toBe(1_000);
  });

  test("an idempotent op with a lost reply is retried and still ends ok", async () => {
    const { w, hq } = await newWorld();
    let lost = 2;
    hq.loseReplyIf = () => (lost-- > 0 ? { kind: "unreachable", detail: "lost" } : null);
    const res = await hqStore(w.workerCall(hq), hq.clock, w.TEST_HQ_OPS, "ping", {});
    expect(res).toEqual({ ok: true, value: { session_id: w.SID } });
    expect(hq.calls).toHaveLength(3);
    expect(hq.clock.now()).toBe(1_000 + 7_000);
  });

  test("the call carries the caller's variables", async () => {
    const { w, hq } = await newWorld();
    await hqStore(w.workerCall(hq), hq.clock, w.TEST_HQ_OPS, "ping", {});
    // The secret goes on stdin, never in the command line.
    for (const [k, v] of Object.entries(w.SESSION_ENV)) {
      if (k === "DEVD_SESSION_SECRET") expect(hq.calls[0]?.argv.join(" ")).not.toContain(v);
      else expect(hq.calls[0]?.argv).toContain(`${k}=${v}`);
    }
  });
});

describe("hqCallOf with the handoff variables", () => {
  async function callWith(env: Record<string, string>) {
    const w = await world();
    const hw = new w.HqWorld(new FakeClock(1));
    const call = w.workerCallOrNull(hw, env);
    if (call !== null) await call(["inbox"], { timeoutMs: 1 });
    return { call, sent: hw.calls.map((c) => c.argv) };
  }

  test("a call for the handoff session id, with role and card; none with neither", async () => {
    const { call, sent } = await callWith({
      DEVD_HANDOFF_SESSION_ID: "S1",
      DEVD_HANDOFF_ROLE: "engineer",
      DEVD_HANDOFF_CARD: "A-1",
    });
    expect(call).not.toBeNull();
    const argv = sent[0] ?? [];
    expect(argv).toContain("DEVD_SESSION_ID=S1");
    expect(argv).toContain("DEVD_ROLE=engineer");
    expect(argv).toContain("DEVD_CARD=A-1");
    expect((await callWith({})).call).toBeNull();
  });

  test("DEVD_SESSION_ID wins over DEVD_HANDOFF_SESSION_ID", async () => {
    const { sent } = await callWith({
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "X",
      DEVD_HANDOFF_SESSION_ID: "Y",
    });
    expect(sent[0]).toContain("DEVD_SESSION_ID=X");
    expect(sent[0]).not.toContain("DEVD_SESSION_ID=Y");
  });
});

describe("hqCallFor and the worker verbs", () => {
  test("an argv that starts with none of WORKER_VERBS is refused and makes no transport call", async () => {
    const call = await import("../../../src/cli/hq-call.ts");
    expect(call.WORKER_VERBS).toBeDefined();
    const w = await world();
    const hw = new w.HqWorld(new FakeClock(1));
    const send = w.workerCall(hw);
    for (const argv of [["sessions"], ["machine", "list"], ["hq", "sessions"], ["version"], []]) {
      const res = await send(argv, { timeoutMs: 1 });
      expect(res.ok).toBe(false);
    }
    expect(hw.calls).toEqual([]);
  });

  test("devd waiting is a worker verb", async () => {
    const call = await import("../../../src/cli/hq-call.ts");
    expect(call.isWorkerVerb(["waiting", "a build", "--minutes", "5"])).toBe(true);
    expect(call.isWorkerVerb(["gap", "resource", "add", "credential", "key"])).toBe(true);
    expect(call.isWorkerVerb(["gap", "approve", "1"])).toBe(false);
    expect(call.isWorkerVerb(["gap", "list"])).toBe(false);
  });

  test("each verb of the list is sent", async () => {
    const call = await import("../../../src/cli/hq-call.ts");
    expect(call.WORKER_VERBS).toBeDefined();
    const w = await world();
    const hw = new w.HqWorld(new FakeClock(1));
    const send = w.workerCall(hw);
    for (const verb of call.WORKER_VERBS) await send([...verb], { timeoutMs: 1 });
    expect(
      hw.calls.map((c) => c.argv.slice(c.argv.indexOf("devd") + 1, c.argv.indexOf("devd") + 1 + 1)),
    ).toHaveLength(call.WORKER_VERBS.length);
  });

  test("the call sends DEVD_HQ_KEY when the env has it, and the secret on stdin", async () => {
    const w = await world();
    const hw = new w.HqWorld(new FakeClock(1));
    const send = w.workerCallOrNull(hw, { DEVD_HQ_KEY: "k1", DEVD_SESSION_SECRET: "sek" });
    // A call with a key and no session id is a call to HQ.
    expect(send).not.toBeNull();
    await send?.(["hq-store", "ping", "{}"], { timeoutMs: 1 });
    const sent = hw.calls[0];
    expect(sent?.argv).toContain("DEVD_HQ_KEY=k1");
    expect(sent?.argv.join(" ")).not.toContain("sek");
    expect(sent?.opts.stdin).toBe("sek\n");
  });
});
