import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("inside one pass with the read memo on, a move out of done drops the remembered answer", () => {
  const res = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  const s = res.value;
  s.appendEvent("card.done", { card: "A-1" });
  s.setCardStage("A-1", "todo", "done", "test");
  s.beginPassReads();
  expect(s.hasCardDone("A-1")).toBe(true);
  expect(s.hasCardDone("A-1")).toBe(true);
  s.setCardStage("A-1", "done", "todo", "test");
  expect(s.hasCardDone("A-1")).toBe(false);
  s.endPassReads();
});
