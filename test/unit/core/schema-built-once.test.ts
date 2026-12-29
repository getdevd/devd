import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { POINTER_ROW, Store } from "../../../src/core/store.ts";
import { BLOCK_LIST, blocksOf } from "../../../src/sessions/claude/transcript.ts";
import { tempDir } from "../../helpers/tmp.ts";

function openStore(clock = new FakeClock(1000)): Store {
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

describe("blocksOf", () => {
  test("keeps valid blocks and drops invalid items", () => {
    expect(
      blocksOf([{ type: "text" }, { type: "tool_use", name: "Bash", input: { a: 1 } }]),
    ).toEqual([
      { type: "text", input: undefined },
      { type: "tool_use", name: "Bash", input: { a: 1 } },
    ]);
    expect(blocksOf([{ type: "text" }, 5, null, { name: "x" }, { type: 3 }])).toEqual([
      { type: "text", input: undefined },
    ]);
    expect(blocksOf("text")).toEqual([]);
    expect(blocksOf(undefined)).toEqual([]);
  });

  test("parses through the one module-level schema on every call", () => {
    const spy = spyOn(BLOCK_LIST, "safeParse");
    blocksOf([]);
    blocksOf([{ type: "text" }]);
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRestore();
  });
});

describe("pointers", () => {
  test("returns numeric pointers to existing messages by time then id", () => {
    const clock = new FakeClock(1000);
    const store = openStore(clock);
    const a = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "eng:A-1",
      text: "one",
    });
    const b = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "eng:A-1",
      text: "two",
    });
    const c = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "eng:A-1",
      text: "three",
    });
    const other = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "eng:B-1",
      text: "x",
    });
    clock.advance(2000);
    store.appendEvent("message.pointer-pushed", { message: c });
    clock.advance(-1000);
    store.appendEvent("message.pointer-pushed", { message: b });
    store.appendEvent("message.pointer-pushed", { message: a });
    store.appendEvent("message.pointer-pushed", { message: String(a) });
    store.appendEvent("message.pointer-pushed", { message: 9999 });
    store.appendEvent("message.pointer-pushed", { message: other });
    expect(store.pointers(["eng:A-1"])).toEqual([
      { at: 2000, message: b },
      { at: 2000, message: a },
      { at: 3000, message: c },
    ]);
  });

  test("parses each row through the one module-level schema", () => {
    const store = openStore();
    const a = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "eng:A-1",
      text: "one",
    });
    store.appendEvent("message.pointer-pushed", { message: a });
    store.appendEvent("message.pointer-pushed", { message: a });
    const spy = spyOn(POINTER_ROW, "parse");
    store.pointers(["eng:A-1"]);
    store.pointers(["eng:A-1"]);
    expect(spy).toHaveBeenCalledTimes(4);
    spy.mockRestore();
  });
});
