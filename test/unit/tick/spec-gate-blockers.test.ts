/** The spec gate blockers close from the stored card state, whatever check they were opened with. */
import { beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { blockerPass } from "../../../src/tick/blocker-pass.ts";
import type { TickCtx } from "../../../src/tick/pass.ts";
import { loose } from "../../helpers/loose.parser.ts";
import * as specPass from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

beforeEach(() => {
  expect(typeof Store.prototype.cardState).toBe("function");
  expect(typeof specPass.seedSpecState).toBe("function");
});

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
  return { store, ctx, open };
}

test("an admit.no-spec-pass blocker closes once the card is ready/queued, not before", async () => {
  const w = world();
  specPass.seedSpecState(w.store, "A-1", "PASS");
  w.store.saveCardText({
    card_id: "A-1",
    connection: "c",
    title: "t",
    description: "changed",
    saved_at: 2,
  });
  expect(w.store.cardState("A-1")?.substate).toBe("unreviewed");
  const b = w.open("A-1", "admit.no-spec-pass");
  await blockerPass(w.ctx);
  expect(w.store.getBlocker(b.id)?.closed_at ?? null).toBeNull();
  specPass.seedSpecState(w.store, "A-1", "PASS");
  await blockerPass(w.ctx);
  expect(w.store.getBlocker(b.id)?.closed_at ?? null).not.toBeNull();
});

test("a spec-review.unchanged blocker holds only while the card is draft/spec-failed", async () => {
  const w = world();
  specPass.seedSpecState(w.store, "A-2", "FAIL");
  const b = w.open("A-2", "spec-review.unchanged");
  await blockerPass(w.ctx);
  expect(w.store.getBlocker(b.id)?.closed_at ?? null).toBeNull();
  w.store.saveCardText({
    card_id: "A-2",
    connection: "c",
    title: "t",
    description: "edited",
    saved_at: 3,
  });
  await blockerPass(w.ctx);
  expect(w.store.getBlocker(b.id)?.closed_at ?? null).not.toBeNull();
});

test("a spec gate blocker closes before a slower check of an earlier blocker runs", async () => {
  const w = world();
  const calls: string[] = [];
  Object.assign(w.ctx.seams, {
    originCheck: async () => {
      calls.push(w.store.getBlocker(b.id)?.closed_at == null ? "origin-first" : "origin-after");
      return "does not match";
    },
  });
  for (const card of ["A-3", "A-9"])
    w.store.saveCardText({
      card_id: card,
      connection: "c",
      title: "t",
      description: "x",
      saved_at: 1,
    });
  openBlocker(w.store, {
    card: "A-9",
    project: "p",
    cause: "spec-review.origin",
    detail: "detail",
    remedy: { kind: "card-edit", text: "fix" },
    check: { kind: "origin" },
  });
  specPass.seedSpecState(w.store, "A-3", "PASS");
  const b = w.open("A-3", "admit.no-spec-pass");
  await blockerPass(w.ctx);
  expect(calls).toEqual(["origin-after"]);
});
