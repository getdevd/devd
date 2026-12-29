import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import * as lifecycle from "../../../src/sessions/lifecycle.ts";
import {
  type LifecycleDeps,
  recoverFor,
  resumeSession,
  resumeSessionLocked,
} from "../../../src/sessions/lifecycle.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

function world() {
  const clock = new FakeClock(1000000);
  const opened = Store.open(join(tempDir(), "db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new StubRunner();
  const cwd = tempDir();
  store.insertSession({
    session_id: "e",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: null,
    machine: "f",
    runtime: "fake",
    handle: "h",
    cwd,
    status: "gone",
    started_at: 1,
  });
  const state = (name: string) =>
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("A-1"),
      title: "t",
      state_id: name,
      state_name: name,
      url: "",
      refreshed_at: clock.now(),
    });
  state("In Review");
  store.recordLanding(CardId.parse("A-1"), "a".repeat(40));
  let wakes = 0;
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    clock,
    machines: { f: { slots: 1, ssh: { host: "h", user: "u", key: "/k" } } },
    ensure: async () => {
      wakes++;
      return ok(undefined);
    },
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
  };
  const row = () => {
    const r = store.getSession("e");
    if (!r) throw new Error("row");
    return r;
  };
  return { store, runner, deps, state, row, wakes: () => wakes };
}

test("landed In Review refuses manual and locked resumes before wake or runner; override is request-scoped and audited", async () => {
  const w = world();
  const req = { session: "e", message: undefined, env: {} };
  for (const resume of [resumeSession, resumeSessionLocked]) {
    const result = await resume(req, w.deps);
    expect(result).toMatchObject({ ok: false, error: { kind: "refused" } });
    if (!result.ok && result.error.kind === "refused")
      expect(result.error.reason).toContain("In Review after landing");
  }
  expect(w.wakes()).toBe(0);
  expect(w.runner.resumes).toHaveLength(0);
  expect(
    (await resumeSession({ ...req, override: { actor: "manager", reason: "r" } }, w.deps)).ok,
  ).toBe(true);
  const override = w.store.eventsOfKind("card.override");
  expect(override).toHaveLength(1);
  expect(override[0]?.data).toMatchObject({
    card: "A-1",
    action: "resume",
    actor: "manager",
    reason: "r",
  });
  expect(w.store.eventsOfKind("session.resume").at(-1)?.data.override).toBe(override[0]?.id);
});

test("message recovery and tick holding leave landed In Review messages pending and deduplicate the refusal; Done still acks", async () => {
  const w = world();
  const message = w.store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "eng:A-1",
    text: "status?",
  });
  await recoverFor("eng:A-1", w.deps, {});
  await recoverFor("eng:A-1", w.deps, {});
  const notes: string[] = [];
  expect(lifecycle.engineerCardHolds(w.row(), w.deps, lifecycle.newCardReads(), notes)).toBe(true);
  expect(w.store.pendingMessages(["eng:A-1"]).map((m) => m.id)).toContain(message);
  expect(w.store.eventsOfKind("session.resume-refused")).toHaveLength(1);
  expect(w.wakes()).toBe(0);
  expect(w.runner.resumes).toHaveLength(0);
  w.state("Done");
  await recoverFor("eng:A-1", w.deps, {});
  expect(w.store.pendingMessages(["eng:A-1"])).toHaveLength(0);
});

test("fresh changed spec text does not hold a manual or locked resume", async () => {
  for (const path of ["manual", "locked"]) {
    const w = world();
    w.state("Todo");
    const save = (description: string) =>
      w.store.saveCardText({
        card_id: LinearId.parse("A-1"),
        connection: "c",
        title: "t",
        description,
        saved_at: 1,
      });
    save("approved");
    w.store.addSpecReview({
      card_id: "A-1",
      round: 1,
      verdict: "PASS",
      reply: "PASS",
      draft: "approved",
      draft_sha256: "",
    });
    seedSpecState(w.store, "A-1", "PASS", "approved");
    const deps = {
      ...w.deps,
      refreshCard: async () => {
        save("changed");
        return null;
      },
    };
    const result = await (path === "manual" ? resumeSession : resumeSessionLocked)(
      { session: "e", message: undefined, env: {} },
      deps,
    );
    expect(result.ok).toBe(true);
    expect(w.runner.resumes).toHaveLength(1);
  }
});

test("fresh approved text clears a stale cached mismatch before admission", async () => {
  const w = world();
  w.state("Todo");
  const save = (description: string) =>
    w.store.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "c",
      title: "t",
      description,
      saved_at: 1,
    });
  save("stale");
  w.store.addSpecReview({
    card_id: "A-1",
    round: 1,
    verdict: "PASS",
    reply: "PASS",
    draft: "approved",
    draft_sha256: "",
  });
  seedSpecState(w.store, "A-1", "PASS", "approved");
  let reads = 0;
  const result = await resumeSession(
    { session: "e", message: undefined, env: {} },
    {
      ...w.deps,
      refreshCard: async () => {
        reads++;
        save("approved");
        return null;
      },
    },
  );
  expect(result.ok).toBe(true);
  expect(reads).toBe(1);
  expect(w.runner.resumes).toHaveLength(1);
});
