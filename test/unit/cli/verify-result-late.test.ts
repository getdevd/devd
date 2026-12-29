import { expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { HqWorld, run } from "../../helpers/hq-world.ts";

const ENG = "11111111-1111-4111-8111-111111111111";
const SECRET = "engineer-secret";
const SSH = { SSH_ORIGINAL_COMMAND: "printf x; 'sh' 'env'" };

/** HQ with a worker Engineer that has stopped, as the Engineer of a background verify does. */
function stoppedEngineer() {
  const hq = new HqWorld(new FakeClock(1_000_000));
  hq.store((s) => {
    s.insertSession({
      session_id: ENG,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "devd",
      machine: "w1",
      runtime: "claude",
      handle: ENG,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(SECRET),
    });
    s.recordSessionExit(ENG, "stop");
  });
  const stoppedAt = hq.clock.now();
  hq.clock.advance(60_000);
  const record = (kind: string, data: Record<string, unknown>) =>
    run(["hq-store", "appendEvent", JSON.stringify({ kind, data })], {
      home: hq.home,
      clock: hq.clock,
      env: { ...SSH, DEVD_SESSION_ID: ENG, DEVD_SESSION_SECRET: SECRET },
      hqOps: hq.hqOps,
    });
  const results = () =>
    hq.store((s) => [...s.eventsOfKind("command.ok"), ...s.eventsOfKind("command.failed")]);
  return { record, results, stoppedAt };
}

const base = { session: ENG, card: "A-1", command: "verify", key: "A-1|verify" };

test("a stopped session's verify that is refused stores one command.failed newer than the stop", async () => {
  const w = stoppedEngineer();
  const res = await w.record("command.failed", { ...base, exit: 1, line: "hq-failed" });
  expect(res.code).toBe(0);
  const found = w.results();
  expect(found.map((e) => [e.kind, e.data.key])).toEqual([["command.failed", "A-1|verify"]]);
  expect(found[0]?.at).toBeGreaterThan(w.stoppedAt);
});

test("a stopped session's verify that passes stores one command.ok newer than the stop", async () => {
  const w = stoppedEngineer();
  const res = await w.record("command.ok", base);
  expect(res.code).toBe(0);
  const found = w.results();
  expect(found.map((e) => [e.kind, e.data.key])).toEqual([["command.ok", "A-1|verify"]]);
  expect(found[0]?.at).toBeGreaterThan(w.stoppedAt);
});

test("a stopped session may not store the result of another command", async () => {
  const w = stoppedEngineer();
  const res = await w.record("command.ok", { ...base, command: "ship", key: "A-1|ship" });
  expect(res.code).not.toBe(0);
  expect(w.results()).toEqual([]);
});
