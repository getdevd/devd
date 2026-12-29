/** Placement spreads Engineers: the fitting machine with the fewest running Engineers is picked. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { placeEngineer } from "../../../src/sessions/place.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };
const spec = (clones: string[]) => ({ slots: 2, ssh, repos: { p1: clones } });
const CLONES: Record<string, string[]> = { a: ["/a1", "/a2"], b: ["/b1", "/b2"] };
const machinesIn = (order: readonly string[]) =>
  Object.fromEntries(order.map((alias) => [alias, spec(CLONES[alias] ?? [])]));
const orders: readonly (readonly string[])[] = [
  ["a", "b"],
  ["b", "a"],
];

/** A store that holds one running Engineer per entry of `on`, in order. */
function world(on: readonly string[]) {
  const opened = Store.open(join(tempDir(), "d.db"), new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const add = (machine: string, n: number) =>
    store.insertSession({
      session_id: `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`,
      name: `eng:A-${n}`,
      role: "engineer",
      card_id: `A-${n}`,
      project: "p1",
      machine,
      runtime: "claude",
      handle: `h${n}`,
      cwd: `/w/A-${n}`,
      status: "running",
      started_at: n,
    });
  on.forEach((machine, i) => {
    add(machine, i + 1);
  });
  const next = (order: readonly string[]) => {
    const placed = placeEngineer({
      machines: machinesIn(order),
      project: "p1",
      running: store.runningSessions(),
      reachable: new Set(order),
    });
    if (placed.ok) add(placed.value.machine, store.runningSessions().length + 1);
    return placed;
  };
  return { next };
}

test("the empty machine is chosen over one that runs an Engineer, in both orders", () => {
  for (const order of orders)
    for (const busy of ["a", "b"]) {
      const placed = world([busy]).next(order);
      expect(placed.ok ? placed.value.machine : placed.error).toBe(busy === "a" ? "b" : "a");
    }
});

test("with no Engineer on either machine, the next two placements go to different machines", () => {
  for (const order of orders) {
    const w = world([]);
    const first = w.next(order);
    const second = w.next(order);
    expect(first.ok && second.ok).toBe(true);
    expect(first.ok && second.ok && first.value.machine !== second.value.machine).toBe(true);
  }
});

test("a machine at its slot limit is never chosen", () => {
  for (const order of orders) {
    const placed = world(["a", "a"]).next(order);
    expect(placed.ok ? placed.value.machine : placed.error).toBe("b");
    expect(world(["a", "a", "b", "b"]).next(order).ok).toBe(false);
  }
});
