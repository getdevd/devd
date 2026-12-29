import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { addOwnerNeed } from "../../../src/core/owner-need.ts";
import { type SessionRole, Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, resumeSession } from "../../../src/sessions/lifecycle.ts";
import { isParked, recordPark } from "../../../src/tick/park.ts";
import { openWaitStops } from "../../../src/tick/wait-stop.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ENG = "00000000-0000-4000-8000-0000000000c1";
const EM = "00000000-0000-4000-8000-0000000000c2";
const TL = "00000000-0000-4000-8000-0000000000c3";
const VER = "00000000-0000-4000-8000-0000000000c4";

function rig() {
  const clock = new FakeClock(10_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = new StubRunner();
  const row = (id: string, role: SessionRole, extra: object = {}) =>
    store.insertSession({
      session_id: id,
      name: `${role}:${id}`,
      role,
      card_id: role === "engineer" ? "A-1" : null,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: id,
      cwd: tempDir(),
      status: "running",
      started_at: clock.now(),
      ...extra,
    });
  row(ENG, "engineer");
  store.recordSessionExit(ENG, null);
  row(EM, "em");
  row(TL, "tl");
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: {},
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
  };
  const park = () =>
    recordPark(store, { card: "A-1", project: "p", reason: "ops", by: "operator", until: null });
  const resume = (session: string, override?: { actor: string; reason: string }) =>
    resumeSession(
      { session, message: undefined, env: {}, ...(override ? { override } : {}) },
      deps,
    );
  return { store, row, park, resume };
}

const newestPark = (s: Store) => s.latestParkEvent("A-1", "p");

test("an EM override resume lifts an operator park, by the EM", async () => {
  const r = rig();
  r.park();
  const res = await r.resume(ENG, { actor: EM, reason: "r" });
  expect(res.ok).toBe(true);
  expect(isParked(r.store, "A-1", "p")).toBe(false);
  expect(newestPark(r.store)?.kind).toBe("card.unparked");
  expect(newestPark(r.store)?.data.by).toBe(EM);
});

test("an override from the shell lifts an operator park, by cli", async () => {
  const r = rig();
  r.park();
  const res = await r.resume(ENG, { actor: "cli", reason: "r" });
  expect(res.ok).toBe(true);
  expect(isParked(r.store, "A-1", "p")).toBe(false);
  expect(newestPark(r.store)?.kind).toBe("card.unparked");
  expect(newestPark(r.store)?.data.by).toBe("cli");
});

test("a TL override resume leaves the park and says who lifts it", async () => {
  const r = rig();
  r.park();
  const res = await r.resume(ENG, { actor: TL, reason: "r" });
  expect(res.ok).toBe(true);
  expect(isParked(r.store, "A-1", "p")).toBe(true);
  expect(newestPark(r.store)?.kind).toBe("card.parked");
  const text = res.ok ? res.value.warnings.join("\n") : "";
  expect(text).toContain("stays parked");
  expect(text).toContain("only the operator or an EM");
});

test("a resume with no override is refused with the park text", async () => {
  const r = rig();
  r.park();
  const res = await r.resume(ENG);
  expect(res.ok).toBe(false);
  expect(!res.ok && res.error.kind === "refused" ? res.error.reason : "").toContain("parked");
  expect(r.store.eventsOfKind("card.unparked")).toHaveLength(0);
});

test("an open owner need keeps the card parked after an override resume", async () => {
  const r = rig();
  addOwnerNeed(r.store, {
    card: "A-1",
    what: "a key",
    env: null,
    machine: "hq",
    project: "p",
    by: "t",
  });
  expect(isParked(r.store, "A-1", "p")).toBe(true);
  const res = await r.resume(ENG, { actor: EM, reason: "r" });
  expect(res.ok).toBe(true);
  expect(isParked(r.store, "A-1", "p")).toBe(true);
  expect(r.store.eventsOfKind("card.unparked")).toHaveLength(0);
});

test("an override resume ends the open wait of a verifier", async () => {
  const r = rig();
  r.row(VER, "engineer", { verifier: true });
  r.store.recordSessionExit(VER, null);
  r.store.appendEvent("tick.wait-stop", {
    session: VER,
    card: "A-1",
    project: "p",
    until: 99_999_999,
    reason: "w",
  });
  expect(openWaitStops({ store: r.store }).has(VER)).toBe(true);
  const res = await r.resume(VER, { actor: EM, reason: "r" });
  expect(res.ok).toBe(true);
  expect(openWaitStops({ store: r.store }).has(VER)).toBe(false);
});
