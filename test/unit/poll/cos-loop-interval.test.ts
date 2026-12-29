/** The poll types `audit loop` into the em pane only when a decision waits, never on a timer. */
import { expect, test } from "bun:test";
import { addOwnerNeed } from "../../../src/core/owner-need.ts";
import { cosRig, T0 } from "../../helpers/cos-rig.ts";

const SEC = 1000;
const INTERVAL = 30 * 60;

/** A poll pass every minute of virtual time, from `from` to `to` seconds after T0. */
async function passes(r: ReturnType<typeof cosRig>, from: number, to: number) {
  for (let t = from; t <= to; t += 60) {
    r.clock.advance(T0 + t * SEC - r.clock.now());
    await r.pass();
  }
}

const lines = (r: ReturnType<typeof cosRig>) => r.typed.filter((x) => x.text === "audit loop");

test("over three loop intervals with only devd notices at em nothing is typed", async () => {
  const r = cosRig();
  r.addEm();
  r.store.addDevdMessage({
    kind: "owner-decisions-open",
    type: "message",
    from: "poll",
    to: "em",
    text: "a notice",
    message_class: "owner-decision",
  });
  r.store.addDevdMessage({
    kind: "owner-decisions-open",
    type: "message",
    from: "tick",
    to: "em",
    text: "a plain notice",
  });
  await passes(r, 0, 3 * INTERVAL);
  // Only the page-publish message of the first digest wakes the session, once.
  expect(lines(r)).toHaveLength(1);
  expect(r.typed).toHaveLength(1);
  expect(r.store.eventsOfKind("cos.loop")).toHaveLength(1);
});

test("an ask types the line once, however many passes follow", async () => {
  const r = cosRig();
  r.addEm();
  await passes(r, 0, 120);
  r.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "owner",
    to: "em",
    text: "may I?",
  });
  await passes(r, 180, 3 * INTERVAL);
  // One line for the page of the first digest, one for the ask.
  expect(lines(r)).toHaveLength(2);
  expect(r.store.eventsOfKind("cos.loop")).toHaveLength(2);
});

test("an operator message of class owner-decision types the line once", async () => {
  const r = cosRig();
  r.addEm();
  r.store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "ops",
    to: "em",
    text: "needs the owner",
    message_class: "owner-decision",
  });
  await passes(r, 0, INTERVAL);
  expect(lines(r)).toHaveLength(1);
});

test("a new owner need types the line once and a second need once more", async () => {
  const r = cosRig();
  r.addEm();
  const need = (what: string) =>
    addOwnerNeed(r.store, {
      card: "A-1",
      what,
      env: null,
      machine: "hq",
      project: null,
      by: "ops",
    });
  need("a key");
  await passes(r, 0, 600);
  expect(lines(r)).toHaveLength(1);
  need("a token");
  await passes(r, 660, 1200);
  expect(lines(r)).toHaveLength(2);
});

test("a refused wake is tried again on the next pass and types once when it works", async () => {
  const r = cosRig();
  r.addEm();
  r.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "owner",
    to: "em",
    text: "may I?",
  });
  r.refuse.on = true;
  expect((await r.pass()).join(" ")).toContain("pane busy");
  expect(r.store.eventsOfKind("cos.loop")).toHaveLength(0);
  r.refuse.on = false;
  r.clock.advance(60 * SEC);
  await r.pass();
  r.clock.advance(60 * SEC);
  await r.pass();
  expect(lines(r)).toHaveLength(1);
});

test("a day with no change still stores its digest: the message of 3 lines", async () => {
  const r = cosRig();
  r.addEm();
  await r.pass();
  // The next digest is due at 06:00 UTC of the next day, 22 hours after T0 (08:00 UTC).
  r.clock.advance(T0 + 22 * 3600 * SEC - r.clock.now());
  await r.pass();
  const sent = r.store.messagesOf(["owner"]).filter((m) => m.from_addr === "em");
  expect(sent).toHaveLength(2);
  expect(sent[1]?.text.split("\n")).toHaveLength(3);
  expect(sent[1]?.text).toMatch(/^0 shipped\./);
  // The page of each digest asks the session to publish it: one line each.
  expect(r.typed).toHaveLength(2);
});
