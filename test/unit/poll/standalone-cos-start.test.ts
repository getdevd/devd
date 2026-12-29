/** On a one-machine install the poll starts the first session at em; nothing else does. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { addOwnerNeed } from "../../../src/core/owner-need.ts";
import { cosHandoffPath } from "../../../src/poll/cos-handoff.ts";
import { chiefOfStaffPass } from "../../../src/poll/cos-loop.ts";
import { cosRig } from "../../helpers/cos-rig.ts";

function rig(config: object = {}) {
  const r = cosRig(config);
  const starts: string[] = [];
  const pass = () =>
    chiefOfStaffPass({
      store: r.store,
      clock: r.clock,
      home: r.dot,
      env: {},
      readConfig: r.readConfig,
      life: r.life,
      trackerOk: true,
      startChiefOfStaff: async (prompt) => {
        starts.push(prompt);
        return [];
      },
    });
  return { ...r, starts, pass };
}

test("a pass with no session row starts one, and a pass with the row running starts none", async () => {
  const r = rig();
  await r.pass();
  expect(r.starts).toHaveLength(1);
  expect(r.starts[0]).toContain("You were restarted");
  r.addEm("running");
  await r.pass();
  expect(r.starts).toHaveLength(1);
});

test("a gone row is restarted as before and is not a first start", async () => {
  const r = rig();
  r.addEm("gone");
  await r.pass();
  expect(r.starts).toHaveLength(0);
  expect(r.resumed).toHaveLength(1);
});

test("a gone row with a stop in progress starts nothing", async () => {
  const r = rig();
  r.addEm("running");
  expect(r.store.markStopping("s-em", () => true)).toBe(true);
  new Database(`${r.dot}/devd.db`).run(
    "UPDATE sessions SET status = 'gone' WHERE session_id = 's-em'",
  );
  await r.pass();
  expect(r.starts).toHaveLength(0);
  expect(r.resumed).toHaveLength(0);
});

test("a config with machines and a config with the split off start nothing", async () => {
  const machines = rig({
    machines: { a: { slots: 2, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/a"] } } },
  });
  await machines.pass();
  expect(machines.starts).toHaveLength(0);
  const off = rig({ operator: { enabled: false } });
  off.store.setOperatorOn(false);
  await off.pass();
  expect(off.starts).toHaveLength(0);
});

test("with no ops row a new owner need wakes the session once and writes the handoff", async () => {
  const r = rig();
  r.addEm("running");
  addOwnerNeed(r.store, {
    card: "MOX-1",
    what: "a key",
    env: null,
    machine: "hq",
    project: null,
    by: "s-em",
  });
  await r.pass();
  await r.pass();
  expect(r.typed.filter((t) => t.text === "audit loop")).toHaveLength(1);
  expect(r.store.newestEventOfKind("cos.loop")).not.toBeNull();
  expect(existsSync(cosHandoffPath(r.dot))).toBe(true);
  expect(r.store.listSessions().some((s) => s.role === "operator")).toBe(false);
});
