import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, resumeSession } from "../../../src/sessions/lifecycle.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000b1";

/** An Engineer that blocked after `before`, with `rounds` review rounds used. */
function rig(
  rounds: number,
  before: "cap" | "fail" | "other",
  reason = "Review cap reached on one finding",
) {
  const clock = new FakeClock(10_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = new StubRunner();
  store.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: clock.now(),
  });
  store.recordSessionExit(ID, null);
  for (let r = 1; r <= rounds; r++)
    store.recordReviewVerdict({
      card_id: "A-1",
      base_commit: "b",
      head_tree: `t${r}`,
      round: r,
      verdict: "FAIL",
      findings: "[]",
    });
  if (before === "cap") store.appendEvent("review.refused", { card: "A-1", reason: "cap-reached" });
  else if (before === "fail") store.appendEvent("review.call", { card: "A-1", outcome: "FAIL" });
  else store.appendEvent("ship.call", { card: "A-1", outcome: "refused", reason: "other" });
  store.appendEvent("card.blocked", { card: "A-1", session: ID, reason });
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: {},
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
  };
  const resume = (override?: { actor: string; reason: string }) =>
    resumeSession(
      { session: ID, message: undefined, env: {}, ...(override ? { override } : {}) },
      deps,
    );
  return { store, runner, resume };
}

const reason = (res: Awaited<ReturnType<typeof resumeSession>>): string =>
  !res.ok && res.error.kind === "refused" ? res.error.reason : "";

test("a manual resume is refused while the review cap is 9 of 9", async () => {
  const r = rig(9, "cap");
  const res = await r.resume();
  expect(reason(res)).toContain("review-cap");
  expect(r.runner.resumes).toHaveLength(0);
});

test("a manual resume goes on once the cap is above the attempts", async () => {
  const r = rig(9, "cap");
  r.store.raiseReviewCap("A-1");
  const res = await r.resume();
  expect(res.ok).toBe(true);
  expect(r.runner.resumes).toHaveLength(1);
});

test("a held manual resume records the gate, the cap and the attempts", async () => {
  const r = rig(9, "cap");
  await r.resume();
  const held = r.store.eventsOfKind("session.resume-held");
  expect(held).toHaveLength(1);
  expect(held[0]?.data).toMatchObject({ gate: "review-cap", cap: 9, attempts: 9 });
});

test("a manual resume of a block that is not a review cap is not held", async () => {
  const r = rig(9, "other", "waiting for an answer");
  const res = await r.resume();
  expect(res.ok).toBe(true);
  expect(r.store.eventsOfKind("session.resume-held")).toHaveLength(0);
});

test("a manual resume is not held when the session resumed after the cap refusal", async () => {
  const r = rig(9, "cap");
  r.store.appendEvent("session.resume", { session: ID });
  r.store.appendEvent("card.blocked", { card: "A-1", session: ID, reason: "a question" });
  const res = await r.resume();
  expect(res.ok).toBe(true);
  expect(r.store.eventsOfKind("session.resume-held")).toHaveLength(0);
});

test("a manual resume is refused after a last-round FAIL block that names the cap", async () => {
  const r = rig(9, "fail");
  const res = await r.resume();
  expect(reason(res)).toContain("review-cap");
  expect(r.runner.resumes).toHaveLength(0);
});

test("a last-round FAIL block for another reason is resumed", async () => {
  const r = rig(9, "fail", "a question about the schema");
  const res = await r.resume();
  expect(res.ok).toBe(true);
});

test("a cap refusal followed by an unrelated block reason is resumed", async () => {
  const r = rig(9, "cap", "a question about the schema");
  const res = await r.resume();
  expect(res.ok).toBe(true);
});

test("a FAIL block that only mentions the review cap is resumed", async () => {
  const r = rig(9, "fail", "A question about the review cap policy");
  const res = await r.resume();
  expect(res.ok).toBe(true);
});

test("a current reasoned decision can resume a review-cap hold and links its override", async () => {
  const r = rig(9, "cap");
  expect((await r.resume({ actor: "manager", reason: "continue within scope" })).ok).toBe(true);
  expect(r.runner.resumes).toHaveLength(1);
  const event = r.store.eventsOfKind("card.override").at(-1);
  expect(event?.data).toMatchObject({
    card: "A-1",
    action: "resume",
    actor: "manager",
    reason: "continue within scope",
  });
  expect(r.store.eventsOfKind("session.resume").at(-1)?.data.override).toBe(event?.id);
});
