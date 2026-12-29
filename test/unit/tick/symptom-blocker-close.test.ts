/** A spec-review.symptom blocker closes from the stored spec review, not from a stage change. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { blockerPass } from "../../../src/tick/blocker-pass.ts";
import type { TickCtx } from "../../../src/tick/pass.ts";
import { loose } from "../../helpers/loose.parser.ts";
import * as specPass from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

function world() {
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const ctx = loose<TickCtx>({
    config: { projects: { p: { repo: "/r/p" } } },
    env: {},
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: { errors: 0, errorEvents: 0 },
    seams: {},
  });
  const open = (card: string, cause: string) =>
    openBlocker(store, {
      card,
      project: "p",
      cause,
      detail: "detail",
      remedy: { kind: "card-edit", text: "fix" },
      check: { kind: "holder-answer" },
    }).blocker;
  const closed = (id: number) => (store.getBlocker(id)?.closed_at ?? null) !== null;
  return { store, ctx, open, closed };
}

test("a symptom blocker closes in one pass when the current text has a stored PASS", async () => {
  const w = world();
  specPass.seedSpecState(w.store, "S-1", "PASS");
  const b = w.open("S-1", "spec-review.symptom");
  expect(b.recheck).toBe('{"kind":"holder-answer"}');
  await blockerPass(w.ctx);
  expect(w.closed(b.id)).toBe(true);
});

test("a symptom blocker with no stored PASS stays open", async () => {
  const w = world();
  specPass.seedSpecState(w.store, "S-2", "FAIL");
  const noReview = w.open("S-2", "spec-review.symptom");
  const noCard = w.open("S-3", "spec-review.symptom");
  await blockerPass(w.ctx);
  expect(w.closed(noReview.id)).toBe(false);
  expect(w.closed(noCard.id)).toBe(false);
});

test("a symptom blocker stays open after a text edit until the current text passes", async () => {
  const w = world();
  specPass.seedSpecState(w.store, "S-4", "PASS");
  w.store.saveCardText({
    card_id: "S-4",
    connection: "c",
    title: "t",
    description: "edited",
    saved_at: 2,
  });
  const b = w.open("S-4", "spec-review.symptom");
  await blockerPass(w.ctx);
  expect(w.closed(b.id)).toBe(false);
  specPass.seedSpecState(w.store, "S-4", "PASS");
  await blockerPass(w.ctx);
  expect(w.closed(b.id)).toBe(true);
});

test("an admit.no-spec-pass blocker is unchanged: open without a PASS", async () => {
  const w = world();
  specPass.seedSpecState(w.store, "S-5", "FAIL");
  const b = w.open("S-5", "admit.no-spec-pass");
  await blockerPass(w.ctx);
  expect(w.closed(b.id)).toBe(false);
});
