import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(): Store {
  const s = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000));
  if (!s.ok) throw new Error(s.error.kind);
  return s.value;
}

test("a repeated request id returns the first row's id, whatever its status, and adds nothing", () => {
  const s = open();
  const id = s.addFollowup("c", "A-1", "x", "req-1");
  expect(s.addFollowup("c", "A-1", "x", "req-1")).toBe(id);
  s.dropFollowup("c", id, "r");
  expect(s.addFollowup("c", "A-1", "x", "req-1")).toBe(id);
  expect(s.listFollowups({ connection: "c" })).toHaveLength(1);
  expect(s.addFollowup("c", "A-1", "x", "req-2")).not.toBe(id);
  expect(s.addFollowup("c", "A-1", "x")).not.toBe(id);
  expect(s.addFollowup("c", "A-1", "x")).not.toBe(id);
  expect(s.listFollowups({ connection: "c" })).toHaveLength(4);
  s.close();
});
