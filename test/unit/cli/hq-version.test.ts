import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { LATEST_SCHEMA_VERSION } from "../../../src/core/store.ts";
import { HQ_SSH, HqWorld, homeWith, run, SESSION_ENV, SID } from "../../helpers/hq-world.ts";

/** Spelled out, so a base without the constants fails by assertion, not by a load error. */
const HQ_PROTOCOL = 2;
const EXIT_HQ_MISMATCH = 8;
const ACTIVE = JSON.stringify({ stop_hook_active: true });
const FRESH = JSON.stringify({ stop_hook_active: false });
const PROMPT = JSON.stringify({ session_id: SID, prompt: "hello" });
const OLD_PROTOCOL = { DEVD_HQ_PROTOCOL: "0" };
const REFUSAL = `HQ speaks protocol ${HQ_PROTOCOL} schema ${LATEST_SCHEMA_VERSION}; this caller sent protocol 0`;

const count = (text: string, part: string) => text.split(part).length - 1;

describe("HQ refuses a call from another protocol or schema", () => {
  const at = (env: Record<string, string>) => ({
    home: homeWith({}),
    clock: new FakeClock(1),
    env,
  });

  test("an old protocol is refused with exit 8, a message on stderr and no stdout", async () => {
    const res = await run(["inbox"], at({ ...SESSION_ENV, ...OLD_PROTOCOL }));
    expect(res.code).toBe(EXIT_HQ_MISMATCH);
    expect(res.err).toContain(`HQ speaks protocol ${HQ_PROTOCOL}`);
    expect(res.err).toContain("protocol 0");
    expect(res.out).toBe("");
  });

  test("an old schema is refused", async () => {
    const res = await run(
      ["inbox"],
      at({ ...SESSION_ENV, DEVD_HQ_SCHEMA: String(LATEST_SCHEMA_VERSION - 1) }),
    );
    expect(res.code).toBe(EXIT_HQ_MISMATCH);
    expect(res.err).toContain(`schema ${LATEST_SCHEMA_VERSION - 1}`);
  });

  test("a call without the variables, or with the current ones, runs", async () => {
    const hq = new HqWorld(new FakeClock(1));
    const plain = await run(["inbox"], { ...at(SESSION_ENV), home: hq.home });
    expect(plain.code).toBe(0);
    const current = await run(["inbox"], {
      ...at({
        ...SESSION_ENV,
        DEVD_HQ_PROTOCOL: String(HQ_PROTOCOL),
        DEVD_HQ_SCHEMA: String(LATEST_SCHEMA_VERSION),
      }),
      home: hq.home,
    });
    expect(current.code).toBe(0);
  });
});

describe("a worker against an HQ of another version", () => {
  const worker = (hq: HqWorld, extra: { stdin?: string } = {}) => ({
    home: homeWith({ hq: HQ_SSH }),
    clock: hq.clock,
    env: SESSION_ENV,
    transport: hq,
    ...extra,
  });

  test("devd tell exits 8, prints the refusal and stores nothing", async () => {
    const hq = new HqWorld(new FakeClock(1));
    hq.override = () => OLD_PROTOCOL;
    const res = await run(["tell", "tl:devd", "hi"], worker(hq));
    expect(res.code).toBe(EXIT_HQ_MISMATCH);
    expect(res.err).toContain(REFUSAL);
    expect(hq.store((s) => s.messagesOf(["tl:devd"]))).toEqual([]);
  });

  test("the calls carry both versions", async () => {
    const hq = new HqWorld(new FakeClock(1));
    await run(["inbox"], worker(hq));
    const argv = hq.calls[0]?.argv ?? [];
    expect(argv).toContain(`DEVD_HQ_PROTOCOL=${HQ_PROTOCOL}`);
    expect(argv).toContain(`DEVD_HQ_SCHEMA=${LATEST_SCHEMA_VERSION}`);
  });

  const unacked = (hq: HqWorld) =>
    hq.store((s) => s.pendingMessages(["eng:MOX-1"])).filter((m) => m.acked_at === null);

  function expectQuiet(res: { code: number; out: string; err: string }, hq: HqWorld) {
    expect(count(res.err, REFUSAL)).toBe(1);
    expect(res.out).not.toContain("decision");
    expect(unacked(hq)).toHaveLength(1);
  }

  test("(a) the Stop hook's idle request is refused", async () => {
    const hq = new HqWorld(new FakeClock(1_000_000));
    hq.tell("pending");
    hq.override = () => OLD_PROTOCOL;
    expectQuiet(await run(["hook", "Stop"], worker(hq, { stdin: ACTIVE })), hq);
  });

  test("(b) the Stop hook's idle call is refused without changing state", async () => {
    const hq = new HqWorld(new FakeClock(1_000_000));
    hq.tell("pending");
    hq.override = (c) => (c.argv.includes("DEVD_HQ_STATE=idle") ? OLD_PROTOCOL : {});
    const res = await run(["hook", "Stop"], worker(hq, { stdin: ACTIVE }));
    expect(hq.changes().filter((c) => c.argv.includes("DEVD_HQ_STATE=idle"))).toHaveLength(1);
    expect(hq.row()?.idle_since).toBeNull();
    expectQuiet(res, hq);
  });

  test("(c) a fresh Stop makes one refused idle call", async () => {
    const hq = new HqWorld(new FakeClock(1_000_000));
    hq.tell("pending");
    hq.override = () => OLD_PROTOCOL;
    const res = await run(["hook", "Stop"], worker(hq, { stdin: FRESH }));
    expect(hq.changes()).toHaveLength(1);
    expectQuiet(res, hq);
  });

  test("(d) the UserPromptSubmit hook", async () => {
    const hq = new HqWorld(new FakeClock(1_000));
    hq.tell("pending");
    hq.override = () => OLD_PROTOCOL;
    expectQuiet(await run(["hook", "UserPromptSubmit"], worker(hq, { stdin: PROMPT })), hq);
  });
});
