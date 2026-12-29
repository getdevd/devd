import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { admitRefusal } from "../../../src/sessions/admit.ts";
import { type LifecycleDeps, recoverFor } from "../../../src/sessions/lifecycle.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = "A-1";

function world() {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new StubRunner();
  const session = (id: string, verifier: true | undefined) =>
    store.insertSession({
      session_id: id,
      name: verifier === true ? `verify:${CARD}:${id}` : `eng:${CARD}`,
      role: "engineer",
      card_id: CARD,
      project: null,
      machine: "f",
      runtime: "fake",
      handle: id,
      cwd: tempDir(),
      status: verifier === true ? "running" : "gone",
      started_at: clock.now(),
      ...(verifier === true ? { verifier } : {}),
    });
  session("e", undefined);
  store.setCardStage(CARD, "todo", "in_review", "test");
  store.recordLanding(CardId.parse(CARD), "a".repeat(40));
  let wakes = 0;
  let started = 0;
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    clock,
    machines: { f: { slots: 2, ssh: { host: "h", user: "u", key: "/k" } } },
    ensure: async () => {
      wakes++;
      return ok(undefined);
    },
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
  };
  /** The start of a verifier: its session first, then the move to In Progress, as `devd spawn` does. */
  const startVerifier = () => {
    clock.advance(1000);
    session(`v${++started}`, true);
    store.setCardStage(CARD, "in_review", "in_progress", "spawn", { actor: "tick" });
  };
  const admitFor = (verifier: boolean) =>
    admitRefusal(
      "resume",
      { role: "engineer", card_id: CARD, project: null, ...(verifier ? { verifier: true } : {}) },
      { store },
    );
  return { store, runner, deps, clock, startVerifier, admitFor, wakes: () => wakes };
}

test("C1: a verifier start keeps the Engineer stopped and its message unread until a FAIL sends the card back", async () => {
  const w = world();
  const message = w.store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: `eng:${CARD}`,
    text: "wait ended",
  });
  w.startVerifier();
  for (let i = 0; i < 2; i++) await recoverFor(`eng:${CARD}`, w.deps, {});
  expect(w.runner.resumes).toHaveLength(0);
  expect(w.wakes()).toBe(0);
  expect(w.store.pendingMessages([`eng:${CARD}`]).map((m) => m.id)).toContain(message);

  w.clock.advance(1000);
  w.store.appendEvent("pmv.verdict", { card: CARD, verdict: "FAIL", commit: "a".repeat(40) });
  await recoverFor(`eng:${CARD}`, w.deps, {});
  expect(w.runner.resumes).toHaveLength(1);
});

test("C2: only a verifier start is refused; a hand move to Todo or In Progress opens the card", () => {
  const started = world();
  started.startVerifier();
  expect(started.admitFor(false)?.detail ?? "none").toContain("after landing");
  expect(started.admitFor(true)).toBeNull();

  const todo = world();
  todo.startVerifier();
  todo.store.setCardStage(CARD, "in_progress", "todo", "hand", { actor: "person" });
  expect(todo.admitFor(false)).toBeNull();

  const hand = world();
  hand.startVerifier();
  hand.clock.advance(1000);
  hand.store.setCardStage(CARD, "in_progress", "todo", "hand");
  hand.store.setCardStage(CARD, "todo", "in_progress", "observed", { actor: "observed" });
  expect(hand.admitFor(false)).toBeNull();
});

test("a reopened verification alone keeps the Engineer stopped; a FAIL verdict opens the card", async () => {
  const w = world();
  const message = w.store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: `eng:${CARD}`,
    text: "wait ended",
  });
  w.store.appendEvent("pmv.verdict", {
    card: CARD,
    verdict: "CANNOT_JUDGE",
    commit: "a".repeat(40),
  });
  w.clock.advance(1000);
  w.store.appendEvent("verify.reopened", { card: CARD });
  w.startVerifier();
  for (let i = 0; i < 2; i++) await recoverFor(`eng:${CARD}`, w.deps, {});
  expect(w.runner.resumes).toHaveLength(0);
  expect(w.wakes()).toBe(0);
  expect(w.store.pendingMessages([`eng:${CARD}`]).map((m) => m.id)).toContain(message);

  w.clock.advance(1000);
  w.store.appendEvent("pmv.verdict", { card: CARD, verdict: "FAIL", commit: "a".repeat(40) });
  await recoverFor(`eng:${CARD}`, w.deps, {});
  expect(w.runner.resumes).toHaveLength(1);

  // After a FAIL verdict a reopened verification changes nothing: the Engineer can work.
  const f = world();
  f.startVerifier();
  f.clock.advance(1000);
  f.store.appendEvent("pmv.verdict", { card: CARD, verdict: "FAIL", commit: "a".repeat(40) });
  f.clock.advance(1000);
  f.store.appendEvent("verify.reopened", { card: CARD });
  expect(f.admitFor(false)).toBeNull();

  // A person's move to Todo opens the card, reopened or not.
  const t = world();
  t.startVerifier();
  t.store.appendEvent("verify.reopened", { card: CARD });
  t.store.setCardStage(CARD, "in_progress", "todo", "hand", { actor: "person" });
  expect(t.admitFor(false)).toBeNull();
});
