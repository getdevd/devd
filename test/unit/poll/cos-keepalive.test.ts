/** A poll pass starts the gone chief of staff again, with no resume cap. */
import { expect, test } from "bun:test";
import { cosHandoffPath, readCosHandoff } from "../../../src/poll/cos-handoff.ts";
import { cosRig } from "../../helpers/cos-rig.ts";

test("a gone em row at the resume cap is started again, five times over", async () => {
  const r = cosRig();
  r.addEm("gone", 3);
  expect(r.store.getSession("s-em")?.auto_resumes).toBe(3);
  for (let n = 1; n <= 5; n++) {
    r.runner.status_.set("s-em", "stopped");
    r.store.recordSessionExit("s-em", null);
    expect(r.store.getSession("s-em")?.status).toBe("gone");
    const warnings = await r.pass();
    expect(warnings).toEqual([]);
    expect(r.store.getSession("s-em")?.status).toBe("running");
    expect(r.store.eventsOfKind("cos.restarted")).toHaveLength(n);
    expect(r.resumed).toHaveLength(n);
  }
});

test("the launch prompt of the new session names the handoff file", async () => {
  const r = cosRig();
  r.addEm("gone", 3);
  await r.pass();
  expect(r.resumed.at(-1)?.firstMessage).toContain(cosHandoffPath(r.dot));
  expect(readCosHandoff(r.dot)).not.toBeNull();
});

test("a gone TL row at the cap is not restarted by the loop", async () => {
  const r = cosRig();
  r.addEm();
  r.store.insertSession({
    session_id: "s-tl",
    name: "tl:devd",
    role: "tl",
    card_id: null,
    project: "devd",
    machine: "hq",
    runtime: "claude",
    handle: "h2",
    cwd: "/w",
    status: "gone",
    started_at: 1,
  });
  for (let n = 0; n < 3; n++) r.store.recordAutoResume("s-tl", "crash");
  await r.pass();
  expect(r.resumed).toEqual([]);
  expect(r.store.eventsOfKind("cos.restarted")).toEqual([]);
});

test("with the operator split off the loop does nothing", async () => {
  const r = cosRig();
  r.store.setOperatorOn(false);
  r.addEm("gone", 3);
  await r.pass();
  expect(r.resumed).toEqual([]);
});
