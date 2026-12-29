import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [
  { id: "s-backlog", name: "Backlog", type: "backlog" },
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-started", name: "In Progress", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];
const connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "KEY",
  states: { ready: "Backlog", in_progress: "In Progress", in_review: "In Progress", done: "Done" },
};
const config = Config.parse({
  connections: { c: connection },
  projects: { p: { repo: "/r/o/p", connection: "c" } },
});

async function mod() {
  const m = await import("../../../src/poll/gate-drift.ts").catch(() => null);
  expect(m?.fileOnce).toBeDefined();
  if (m === null) throw new Error("gate-drift.ts is missing");
  return m;
}

function open(path: string) {
  const r = Store.open(path, new FakeClock(1_000));
  if (!r.ok) throw new Error(r.error.kind);
  return r.value;
}

const CARD = { title: "t", description: "d" };

function rig(fake: FakeTracker, path = join(tempDir(), "devd.db")) {
  const { factory } = fakeFactory({ c: fake });
  const warnings: string[] = [];
  const store = open(path);
  const run = async () => {
    const { fileOnce } = await mod();
    await fileOnce(
      { store, config, env: { KEY: "k" }, tracker: factory, warn: (l) => warnings.push(l) },
      "p",
      { check: "chk", event: "chk.filed", card: CARD },
    );
  };
  return { fake, store, warnings, run, path, factory };
}

test("a failed read names the error kind, and a throw names its message", async () => {
  const fake = new FakeTracker(STATES);
  fake.put("A-1", "Done");
  const r = rig(fake);
  r.store.appendEvent("chk.filed", { project: "p", card: "A-1" });
  fake.cards.delete("A-1");
  await r.run();
  expect(r.warnings).toHaveLength(1);
  expect(r.warnings[0]).toContain("not-found");
  const t = rig(new FakeTracker(STATES));
  t.store.appendEvent("chk.filed", { project: "p", card: "A-1" });
  t.fake.card = async () => {
    throw new Error("socket closed");
  };
  await t.run();
  expect(t.warnings[0]).toContain("socket closed");
});

test("filing follows the state type of the last card", async () => {
  const { lastCardOpen } = await mod();
  const rows: [string, string, boolean][] = [
    ["backlog", "Backlog", true],
    ["unstarted", "Todo", true],
    ["started", "In Progress", true],
    ["completed", "Done", false],
    ["canceled", "Canceled", false],
  ];
  for (const [type, name, isOpen] of rows) {
    const fake = new FakeTracker(STATES);
    fake.put("A-1", name);
    const r = rig(fake);
    r.store.appendEvent("chk.filed", { project: "p", card: "A-1" });
    expect([type, await lastCardOpen(r.store, "p", fake, "chk.filed")]).toEqual([
      type,
      { open: isOpen },
    ]);
    await r.run();
    expect([type, fake.calls.filter((c) => c.op === "createCard").length]).toEqual([
      type,
      isOpen ? 0 : 1,
    ]);
  }
});

test("an unreadable last card warns once per card and error, files nothing", async () => {
  const fake = new FakeTracker(STATES);
  fake.put("A-1", "Done");
  const r = rig(fake);
  const creates = () => fake.calls.filter((c) => c.op === "createCard").length;
  const filed = (card: string) => r.store.appendEvent("chk.filed", { project: "p", card });
  filed("A-1");
  fake.failOps.add("card");
  await r.run();
  await r.run();
  await r.run();
  expect(r.warnings).toHaveLength(1);
  expect(creates()).toBe(0);
  // A restart keeps the record.
  r.store.close();
  const again = rig(fake, r.path);
  await again.run();
  expect(again.warnings).toHaveLength(0);
  // A new card id with the same error warns once more, and files nothing.
  again.store.appendEvent("chk.filed", { project: "p", card: "A-2" });
  await again.run();
  await again.run();
  expect(again.warnings).toHaveLength(1);
  expect(creates()).toBe(0);
  again.warnings.length = 0;
  again.store.appendEvent("chk.filed", { project: "p", card: "A-1" });
  // A read that works clears it; the same error warns again. A read with no record adds no event.
  fake.failOps.delete("card");
  const count = () => again.store.eventsOfKind("chk.filed-unreadable").length;
  const before = count();
  await again.run(); // closed card: files one
  expect(count()).toBe(before + 1);
  const n = count();
  fake.cards.clear();
  fake.put("A-9", "Done");
  again.store.appendEvent("chk.filed", { project: "p", card: "A-9" });
  await again.run();
  expect(count()).toBe(n);
  again.store.appendEvent("chk.filed", { project: "p", card: "A-1" });
  fake.failOps.add("card");
  await again.run();
  expect(again.warnings).toHaveLength(1);
  // A new error text warns once more.
  fake.failOnlyWith = { kind: "bad-response", detail: "x" };
  await again.run();
  expect(again.warnings).toHaveLength(2);
  await again.run();
  expect(again.warnings).toHaveLength(2);
});
