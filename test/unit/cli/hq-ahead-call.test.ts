import { describe, expect, test } from "bun:test";
import { newHqAhead } from "../../../src/cli/hq-ahead.ts";
import { hqCallFor, hqStore } from "../../../src/cli/hq-call.ts";
import { HQ_OPS } from "../../../src/cli/hq-ops.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LATEST_SCHEMA_VERSION } from "../../../src/core/store.ts";
import type { ExecOptions, Transport } from "../../../src/remote/transport.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { depsFor, HQ_SSH, homeWith, SESSION_ENV } from "../../helpers/hq-world.ts";

/** HQ's refusal text for a caller of schema `LATEST_SCHEMA_VERSION`, with HQ at `schema`. */
const refusal = (schema: number) =>
  `devd-remote-started\ndevd: refused: HQ speaks protocol 2 schema ${schema}; this caller sent protocol 2 schema ${LATEST_SCHEMA_VERSION}; update devd on the older machine\n`;

/** A transport that refuses every call with HQ at `schema`, and records each call. */
class Refusing implements Transport {
  readonly calls: (readonly string[])[] = [];
  readonly schema: number;
  constructor(schema: number) {
    this.schema = schema;
  }
  async exec(_machine: string, argv: readonly string[], _opts: ExecOptions) {
    this.calls.push(argv);
    return ran(8, "", refusal(this.schema));
  }
}

function rig(schema: number) {
  const transport = new Refusing(schema);
  const box = newHqAhead();
  const deps = {
    ...depsFor(
      { home: homeWith({ hq: HQ_SSH }), clock: new FakeClock(1), env: SESSION_ENV, transport },
      () => {},
      () => {},
    ),
    hqAhead: box,
  };
  const call = hqCallFor(deps);
  if (call === null) throw new Error("no HQ call");
  return { transport, box, call, clock: deps.clock };
}

describe("a call that meets a newer HQ", () => {
  test("the first refusal is noted, and later calls are refused without a call to HQ", async () => {
    const r = rig(LATEST_SCHEMA_VERSION + 1);
    const first = await hqStore(r.call, r.clock, HQ_OPS, "ping", {});
    expect(first.ok).toBe(false);
    if (!first.ok) expect(first.error).toMatchObject({ kind: "failed", exitCode: 8 });
    expect(r.box.ahead).toMatchObject({ protocol: 2, schema: LATEST_SCHEMA_VERSION + 1 });
    const second = await hqStore(r.call, r.clock, HQ_OPS, "ping", {});
    expect(second.ok).toBe(false);
    const tell = await r.call(["tell", "tl:p", "hi"], { timeoutMs: 1 });
    expect(tell.ok && tell.value.exitCode).toBe(8);
    expect(r.transport.calls).toHaveLength(1);
    expect(r.box.opRefused).toBe(true);
  });

  test("a refused event is kept and answered as recorded; it alone is not a refused op", async () => {
    const r = rig(LATEST_SCHEMA_VERSION + 1);
    const input = { kind: "review.call", data: { card: "MOX-1" } };
    const res = await hqStore(r.call, r.clock, HQ_OPS, "appendEvent", input);
    expect(res).toEqual({ ok: true, value: { id: 0 } });
    await hqStore(r.call, r.clock, HQ_OPS, "appendEvent", { kind: "x.y", data: {} });
    expect(r.box.events).toEqual([input, { kind: "x.y", data: {} }]);
    expect(r.box.opRefused).toBe(false);
    expect(r.transport.calls).toHaveLength(1);
  });

  test("an older HQ is not noted, and each call still reaches the transport", async () => {
    const r = rig(LATEST_SCHEMA_VERSION - 1);
    await hqStore(r.call, r.clock, HQ_OPS, "ping", {});
    await hqStore(r.call, r.clock, HQ_OPS, "ping", {});
    expect(r.box.ahead).toBeNull();
    expect(r.transport.calls).toHaveLength(2);
  });
});

describe("hq-forward, the send a waiting process starts", () => {
  /** A transport that answers each call as `reply` does, and records its timeout. */
  function forward(env: Record<string, string>, reply: () => ReturnType<typeof ran>) {
    const timeouts: number[] = [];
    const transport: Transport = {
      exec: async (_m, _argv, opts) => {
        timeouts.push(opts.timeoutMs);
        return reply();
      },
    };
    const box = newHqAhead();
    const clock = new FakeClock(1_000);
    const deps = {
      ...depsFor(
        { home: homeWith({ hq: HQ_SSH }), clock, env: { ...SESSION_ENV, ...env }, transport },
        () => {},
        () => {},
      ),
      hqAhead: box,
    };
    const input = JSON.stringify({ kind: "review.call", data: { card: "MOX-1" } });
    return { run: () => main(["hq-forward", "appendEvent", input], deps), timeouts, box };
  }

  test("a refusal from a newer HQ fails the send: it is not kept as recorded", async () => {
    const f = forward({}, () => ran(8, "", refusal(LATEST_SCHEMA_VERSION + 1)));
    expect(await f.run()).toBe(1);
    expect(f.box.ahead).toBeNull();
    expect(f.timeouts.length).toBeGreaterThanOrEqual(1);
  });

  test("each HQ call ends by the deadline, and none starts after it", async () => {
    const ok = () => ran(0, '{"ok":true,"value":{"id":7}}\n', "devd-remote-started\n");
    const near = forward({ DEVD_SCHEMA_WAIT_UNTIL: "4000" }, ok);
    expect(await near.run()).toBe(0);
    expect(near.timeouts).toHaveLength(1);
    expect(near.timeouts[0]).toBeLessThanOrEqual(3_000);
    const past = forward({ DEVD_SCHEMA_WAIT_UNTIL: "999" }, ok);
    expect(await past.run()).toBe(1);
    expect(past.timeouts).toEqual([]);
  });
});
