import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NO_SESSION = "A-1 has no Engineer session to send back to";
const NO_TREE = "resume refused: worktree /w/A-1 is missing";

function world() {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const ctx: Pick<TickCtx, "failed" | "tally" | "store"> = {
    store,
    tally: newTally(),
    failed: false,
  };
  const count = (card: string) =>
    store.eventsOfKind("tick.error").filter((e) => e.data.card === card).length;
  return { ctx, count };
}

async function pass() {
  const mod = await import("../../../src/tick/pass.ts");
  expect(mod.recordErrorOnce).toBeDefined();
  expect(mod.clearOnceError).toBeDefined();
  return mod;
}

test("five passes for a card with no Engineer session write one error", async () => {
  const { ctx, count } = world();
  const m = await pass();
  for (let i = 0; i < 5; i++) m.recordErrorOnce(ctx, "p", "A-1", "resume", NO_SESSION);
  expect(count("A-1")).toBe(1);
});

test("five passes for a refused resume with a missing worktree write one error", async () => {
  const { ctx, count } = world();
  const m = await pass();
  for (let i = 0; i < 5; i++) m.recordErrorOnce(ctx, "p", "A-1", "resume", NO_TREE);
  expect(count("A-1")).toBe(1);
});

test("a new cause for the card writes one new error", async () => {
  const { ctx, count } = world();
  const m = await pass();
  for (let i = 0; i < 3; i++) m.recordErrorOnce(ctx, "p", "A-1", "resume", NO_SESSION);
  for (let i = 0; i < 3; i++) m.recordErrorOnce(ctx, "p", "A-1", "resume", NO_TREE);
  expect(count("A-1")).toBe(2);
});

test("the same cause after the card had a session again writes one new error", async () => {
  const { ctx, count } = world();
  const m = await pass();
  m.recordErrorOnce(ctx, "p", "A-1", "resume", NO_SESSION);
  m.recordErrorOnce(ctx, "p", "A-1", "resume", NO_SESSION);
  m.clearOnceError(ctx, "A-1");
  m.clearOnceError(ctx, "A-1");
  for (let i = 0; i < 3; i++) m.recordErrorOnce(ctx, "p", "A-1", "resume", NO_SESSION);
  expect(count("A-1")).toBe(2);
});

test("a real error such as a failed tell still writes one error on every pass", async () => {
  const { ctx, count } = world();
  const m = await pass();
  for (let i = 0; i < 5; i++) {
    m.recordErrorOnce(ctx, "p", "A-1", "resume", NO_SESSION);
    m.recordError(ctx, "p", "A-1", "record", "tell tl failed (exit 1)");
  }
  expect(count("A-1")).toBe(6);
});

test("a returned session clears only the no-session cause", async () => {
  const { ctx, count } = world();
  const m = await pass();
  m.recordErrorOnce(ctx, "p", "A-1", "resume", NO_TREE);
  m.clearOnceError(ctx, "A-1", NO_SESSION);
  m.recordErrorOnce(ctx, "p", "A-1", "resume", NO_TREE);
  expect(count("A-1")).toBe(1);
});
