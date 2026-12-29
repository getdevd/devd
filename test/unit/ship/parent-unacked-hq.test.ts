import { expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor, HQ_SSH, HqWorld, homeWith, run, SESSION_ENV } from "../../helpers/hq-world.ts";

/** A worker whose HQ is a real router on a real store. */
async function worker() {
  const mod = await import("../../../src/cli/ship.ts");
  expect(mod.parentUnackedOf).toBeDefined();
  const clock = new FakeClock(1_000);
  const hq = new HqWorld(clock);
  const home = homeWith({ hq: HQ_SSH });
  const deps = depsFor(
    { home, clock, env: SESSION_ENV, transport: hq },
    () => {},
    () => {},
  );
  const ask = async () => {
    const check = mod.parentUnackedOf(deps).parentUnacked;
    expect(check).toBeDefined();
    return (await check?.(5_000)) ?? null;
  };
  return { hq, ask, home, clock };
}

const send = (hq: HqWorld, from: string): number =>
  hq.store((s) =>
    s.addMessage({ kind: "session-tell", type: "message", from, to: "eng:MOX-1", text: "news" }),
  );

test("HQ holds an unacked parent message: the check sees it, and an ack clears it", async () => {
  const w = await worker();
  send(w.hq, "eng:MOX-9");
  expect(await w.ask()).toEqual({ ok: true, value: false });
  const id = send(w.hq, "tl:devd");
  expect(await w.ask()).toEqual({ ok: true, value: true });
  const acked = await run(["ack", String(id)], {
    home: w.home,
    clock: w.clock,
    env: SESSION_ENV,
    transport: w.hq,
  });
  expect(acked.code).toBe(0);
  expect(await w.ask()).toEqual({ ok: true, value: false });
});

test("an HQ failure is named in the error", async () => {
  const w = await worker();
  w.hq.failIf = () => ({ kind: "unreachable", detail: "no route" });
  const res = await w.ask();
  expect(res?.ok).toBe(false);
  if (res !== null && !res.ok) expect(res.error).toContain("no route");
});
