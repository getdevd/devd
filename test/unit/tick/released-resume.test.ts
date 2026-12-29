/** The stopped Engineer of a card that a green release names is resumed once, with the release text. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { releasedText } from "../../../src/tick/base-red.ts";
import { resumeReleased } from "../../../src/tick/released-resume.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "c".repeat(40);

function storeWith(status: "gone" | "running", project = "p1") {
  const opened = Store.open(join(tempDir("released-resume-"), "devd.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "s1",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project,
    machine: "hq",
    runtime: "fake",
    handle: "s1",
    cwd: tempDir("released-resume-cwd-"),
    status,
    started_at: 1,
  });
  store.appendEvent("main.green", { repo: "r", commit: COMMIT, check: "t", cards: ["A-1"] });
  return store;
}

/** Records each resume as the tick's step does, and only when a slot is free. */
function stepOf(store: Store, free: () => boolean) {
  const resumed: string[] = [];
  const step = async (s: { key: string; card: string }, message: string) => {
    if (!free()) return;
    resumed.push(message);
    store.appendEvent("tick.act", { key: s.key, card: s.card, session: "s1", action: "resume" });
  };
  return { resumed, step };
}

test("a stopped Engineer of a released card is resumed once, and waits for a free slot", async () => {
  const store = storeWith("gone");
  let free = false;
  const { resumed, step } = stepOf(store, () => free);
  await resumeReleased({ store }, "p1", step);
  expect(resumed).toEqual([]);
  free = true;
  await resumeReleased({ store }, "p1", step);
  await resumeReleased({ store }, "p1", step);
  expect(resumed).toEqual([releasedText(COMMIT)]);
  store.close();
});

test("a running Engineer, another project and a finished card are not resumed", async () => {
  const running = storeWith("running");
  const other = storeWith("gone", "p2");
  const done = storeWith("gone");
  done.appendEvent("card.done", { card: "A-1" });
  for (const store of [running, other, done]) {
    const { resumed, step } = stepOf(store, () => true);
    await resumeReleased({ store }, "p1", step);
    expect(resumed).toEqual([]);
    store.close();
  }
});
