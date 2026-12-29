import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(): Store {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  // A base without the gate allocation fails here by assertion, not by a missing method.
  expect(typeof opened.value.gatePortBase).toBe("function");
  return opened.value;
}

test("a gate range is held longer than a card's, until it is released", () => {
  const store = open();
  const gate = store.gatePortBase("g1", "box", 1_000);
  const later = 1_000 + 30 * 60_000;
  expect(store.portBaseOf("MOX-1", "box", later)).not.toBe(gate);
  store.releaseGatePorts("g1");
  expect(store.portBaseOf("MOX-2", "box", later)).toBe(gate ?? -1);
});

test("a gate on one machine does not hold a range on another", () => {
  const store = open();
  const gate = store.gatePortBase("g1", "box", 1_000);
  expect(store.portBaseOf("MOX-1", "other", 1_000)).toBe(gate ?? -1);
});

test("a gate gets no range when the ports are used up", () => {
  const store = open();
  let last: number | null = 0;
  for (let i = 0; i < 1000 && last !== null; i++) last = store.gatePortBase(`g${i}`, "box", 1_000);
  expect(last).toBeNull();
});
