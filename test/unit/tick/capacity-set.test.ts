/** The tick stores `capacity.set` for each machine at its first pass and when a machine changes. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { capacityStep } from "../../../src/tick/capacity.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };
const config = (machines: NonNullable<Config["machines"]>): Config => ({
  connections: {},
  projects: {},
  machines,
});

function world() {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const sets = () =>
    store
      .eventsOfKind("capacity.set")
      .map((e): [unknown, unknown] => [e.data.machine, e.data.slots]);
  return { store, sets };
}

test("one capacity.set per machine at the first pass, none at the second", () => {
  const w = world();
  const c = config({
    hq: { slots: 4, engineers: false },
    w1: { slots: 2, ssh },
    w2: { slots: 3, ssh },
  });
  capacityStep(w.store, c);
  expect(w.sets()).toEqual([
    ["hq", 0],
    ["w1", 2],
    ["w2", 3],
  ]);
  capacityStep(w.store, c);
  expect(w.sets()).toHaveLength(3);
});

test("a changed machine, a switched Engineer flag and a removed machine each store one", () => {
  const w = world();
  capacityStep(w.store, config({ w1: { slots: 2, ssh }, w2: { slots: 3, ssh } }));
  capacityStep(w.store, config({ w1: { slots: 5, ssh }, w2: { slots: 3, ssh } }));
  expect(w.sets().slice(2)).toEqual([["w1", 5]]);
  capacityStep(w.store, config({ w1: { slots: 5, ssh, engineers: false }, w2: { slots: 3, ssh } }));
  expect(w.sets().slice(3)).toEqual([["w1", 0]]);
  capacityStep(w.store, config({ w1: { slots: 5, ssh, engineers: false } }));
  expect(w.sets().slice(4)).toEqual([["w2", 0]]);
  capacityStep(w.store, config({ w1: { slots: 5, ssh, engineers: false } }));
  expect(w.sets()).toHaveLength(5);
});
