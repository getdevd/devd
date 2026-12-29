import { expect, test } from "bun:test";
import { runRecorded } from "../../src/cli/command-record.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { hashSessionSecret } from "../../src/sessions/secret.ts";
import { depsFor, HQ_SSH, HqWorld, homeWith } from "../helpers/hq-world.ts";

const ENG = "11111111-1111-4111-8111-111111111111";
const SECRET = "engineer-secret";
const ARGS = ["--full", "--card", "A-1"];

/** HQ with a worker Engineer, running or stopped, and the deps of a verify run in its name. */
function world(stopped: boolean, identity: "DEVD_HANDOFF_SESSION_ID" | "DEVD_SESSION_ID") {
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
    if (stopped) s.recordSessionExit(ENG, "stop");
  });
  hq.clock.advance(60_000);
  const deps = depsFor(
    {
      home: homeWith({ hq: HQ_SSH }),
      clock: hq.clock,
      env: {
        [identity]: ENG,
        DEVD_SESSION_SECRET: SECRET,
        DEVD_ROLE: "engineer",
        DEVD_CARD: "A-1",
        DEVD_PROJECT: "devd",
      },
      transport: hq,
      hqOps: hq.hqOps,
    },
    () => {},
    () => {},
  );
  const results = () =>
    hq.store((s) => [...s.eventsOfKind("command.ok"), ...s.eventsOfKind("command.failed")]);
  return { deps, results };
}

test("a background verify that ends with hq-failed after its session stopped writes one command.failed", async () => {
  const w = world(true, "DEVD_HANDOFF_SESSION_ID");
  const exit = await runRecorded("verify", ARGS, w.deps, (d) => {
    d.err("devd verify: A-1: hq-failed: HQ did not answer\n");
    return 1;
  });
  expect(exit).toBe(1);
  expect(w.results().map((e) => [e.kind, e.data.key])).toEqual([["command.failed", "A-1|verify"]]);
});

test("a background verify that passes after its session stopped writes one command.ok", async () => {
  const w = world(true, "DEVD_HANDOFF_SESSION_ID");
  await runRecorded("verify", ARGS, w.deps, () => 0);
  expect(w.results().map((e) => [e.kind, e.data.key])).toEqual([["command.ok", "A-1|verify"]]);
});

test("a verify of a live session writes exactly one event, not two", async () => {
  const w = world(false, "DEVD_SESSION_ID");
  await runRecorded("verify", ["--card", "A-1"], w.deps, () => 1);
  expect(w.results().map((e) => [e.kind, e.data.key])).toEqual([["command.failed", "A-1|verify"]]);
});

test("the outer call that handed its verify to a unit adds no second event", async () => {
  const w = world(false, "DEVD_SESSION_ID");
  await runRecorded("verify", ARGS, w.deps, (d) => {
    d.handedOff?.();
    return 1;
  });
  expect(w.results()).toEqual([]);
});
