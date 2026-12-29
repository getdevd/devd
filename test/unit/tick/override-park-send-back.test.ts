import { expect, test } from "bun:test";
import { resumeSession } from "../../../src/sessions/lifecycle.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { verifyLanded } from "../../../src/tick/verify-landed.ts";
import { C1, C2, world } from "../../helpers/verify-landed-world.ts";

const parked = (w: ReturnType<typeof world>) =>
  recordPark(w.store, { card: "A-1", project: "p", reason: "ops", by: "operator", until: null });

const tlLines = (w: ReturnType<typeof world>) =>
  w.told.filter((a) => a[1] === "tl:p" && a[2]?.includes("was not resumed"));

test("a park that drops the send-back tells the TL once, with the criteria and the park", async () => {
  const w = world();
  const record = w.ctx.tell;
  // As the real command does, the world's tell stores the message it sends.
  Object.assign(w.ctx, {
    tell: async (argv: readonly string[]) => {
      w.store.addMessage({
        kind: "owner-line",
        type: "message",
        from: "owner",
        to: argv[1] ?? "",
        text: argv[2] ?? "",
      });
      return record(argv, undefined, undefined, "pmv-parked-fail");
    },
  });
  const eng = w.engineer();
  w.store.recordSessionExit(eng, null);
  w.land(C1);
  w.report(C1, "FAIL");
  parked(w);
  const noResume = async () => {};
  await verifyLanded(w.ctx, "p", noResume);
  const first = tlLines(w);
  expect(first).toHaveLength(1);
  expect(first[0]?.[2]).toContain("A-1");
  expect(first[0]?.[2]).toContain("2:");
  expect(first[0]?.[2]).toContain("parked by operator");
  await verifyLanded(w.ctx, "p", noResume);
  expect(tlLines(w)).toHaveLength(1);
});

test("a verifier wait that an override resume ended does not block the next landing", async () => {
  const w = world();
  w.store.recordSessionExit(w.engineer(), null);
  w.land(C1);
  const a = w.verifierAt(1);
  w.store.appendEvent("tick.wait-stop", {
    session: a,
    card: "A-1",
    project: "p",
    until: 99_999_999_999_999,
    reason: "w",
  });
  w.store.recordSessionExit(a, null);
  const res = await resumeSession(
    { session: a, message: undefined, env: {}, override: { actor: "cli", reason: "r" } },
    w.ctx.life,
  );
  expect(res.ok).toBe(true);
  w.runner.status_.set(a, "running");
  w.clock.advance(1_000);
  w.report(C1, "FAIL");
  await w.run();
  expect(w.live()).toEqual([]);
  w.land(C2);
  w.shown.body = C2;
  w.clock.advance(1_000);
  await w.run();
  const started = w.store.eventsOfKind("verify.started").filter((e) => e.data.commit === C2);
  expect(started).toHaveLength(1);
});
