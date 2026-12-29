import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { admitRefusal, readCardState } from "../../../src/sessions/admit.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = "A-1";

test("C1: a card reopened after landing stays open through verifier starts until a new landing", () => {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  let n = 0;
  const session = (verifier: true | undefined) =>
    store.insertSession({
      session_id: `s${++n}`,
      name: verifier === true ? `verify:${CARD}:s${n}` : `eng:${CARD}`,
      role: "engineer",
      card_id: CARD,
      project: null,
      machine: "f",
      runtime: "fake",
      handle: `s${n}`,
      cwd: tempDir(),
      status: verifier === true ? "running" : "gone",
      started_at: clock.now(),
      ...(verifier === true ? { verifier } : {}),
    });
  const land = () => {
    clock.advance(1000);
    store.recordLanding(CardId.parse(CARD), String(n).repeat(40).slice(0, 40).padEnd(40, "a"));
    store.appendEvent("card.landed", { card: CARD });
  };
  const start = () => {
    clock.advance(1000);
    session(true);
    store.setCardStage(CARD, "in_review", "in_progress", "spawn", { actor: "tick" });
  };
  const resume = () =>
    admitRefusal("resume", { role: "engineer", card_id: CARD, project: null }, { store });
  const state = () => readCardState(CARD, { store }, []);

  session(undefined);
  store.setCardStage(CARD, "todo", "in_review", "test");
  land();
  store.setCardStage(CARD, "in_review", "done", "test");
  clock.advance(1000);
  store.setCardStage(CARD, "done", "todo", "symptom");
  // The first verifier start: the move to In Progress must not close the card.
  clock.advance(1000);
  store.setCardStage(CARD, "todo", "in_review", "test");
  start();
  expect(resume()).toBeNull();
  expect(state()).toBe("open");

  // A second verifier start gives the same result.
  clock.advance(1000);
  store.setCardStage(CARD, "in_progress", "in_review", "test");
  start();
  expect(resume()).toBeNull();
  expect(state()).toBe("open");

  // A new landing ends the reopen: the next verifier start leaves the card landed.
  clock.advance(1000);
  store.setCardStage(CARD, "in_progress", "in_review", "test");
  land();
  start();
  expect(resume()?.detail ?? "none").toContain("after landing");
  expect(state()).toBe("landed");
});
