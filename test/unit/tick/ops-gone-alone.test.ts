/** A stopped `ops` session raises no `ops-gone` incident where the chief of staff is alone. */
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cosRig } from "../../helpers/cos-rig.ts";

const MIN = 60_000;
const MACHINES = {
  a: { slots: 2, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/a"] } },
};
const world = (alone: boolean) => ({
  machines: MACHINES,
  chief_of_staff: { alone },
  projects: { devd: { repo: "/r/o/devd" } },
});

function rigWith(alone: boolean) {
  const r = cosRig(world(alone));
  r.addEm();
  r.store.insertSession({
    session_id: "ops1",
    name: "ops",
    role: "operator",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "ops1",
    cwd: "/w",
    status: "gone",
    started_at: 1,
  });
  return r;
}
const raised = (r: ReturnType<typeof rigWith>) => r.store.eventsOfKind("tick.incident");

test("with chief_of_staff.alone true, three passes raise no ops-gone incident", async () => {
  const r = rigWith(true);
  for (let n = 0; n < 3; n++) {
    await r.pass();
    r.clock.advance(MIN);
  }
  expect(raised(r)).toHaveLength(0);
});

test("with chief_of_staff.alone false, the second pass raises it", async () => {
  const r = rigWith(false);
  await r.pass();
  expect(raised(r)).toHaveLength(0);
  r.clock.advance(MIN);
  await r.pass();
  expect(raised(r)).toHaveLength(1);
  expect(raised(r)[0]?.data).toMatchObject({ incident: "ops-gone" });
});

test("an open notice of ops-gone is closed once the chief of staff is alone", async () => {
  const r = rigWith(false);
  await r.pass();
  r.clock.advance(MIN);
  await r.pass();
  const notice = raised(r)[0]?.data.message;
  const open = () => r.store.openOwnerMessages().map((m) => m.id);
  expect(open()).toContain(Number(notice));
  const file = join(r.dot, "config.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  config.chief_of_staff.alone = true;
  writeFileSync(file, JSON.stringify(config));
  r.clock.advance(MIN);
  await r.pass();
  expect(open()).not.toContain(Number(notice));
  expect(r.store.eventsOfKind("tick.incident-cleared")).toHaveLength(1);
});
