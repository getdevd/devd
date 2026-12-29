/** A wake that stays refused for 15 minutes opens one owner request; a typed wake closes it. */
import { expect, test } from "bun:test";
import { unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { isCosNeed, openCosStuck } from "../../../src/tick/cos-stuck.ts";
import { cosRig } from "../../helpers/cos-rig.ts";

const MIN = 60_000;
const DRAFT = "prompt holds a draft";
const requests = (r: ReturnType<typeof cosRig>) => unmetOwnerNeeds(r.store).filter(isCosNeed);
const lines = (r: ReturnType<typeof cosRig>) => r.typed.filter((x) => x.text === "audit loop");

/** A rig with a live em, one ask that waits for it and a pane that refuses with `reason`. */
function waiting(reason: string) {
  const r = cosRig();
  r.addEm();
  r.refuse.on = true;
  r.refuse.reason = `${reason} (pane capture: /x/y.txt)`;
  r.store.addMessage({ kind: "session-tell", type: "ask", from: "tl:p", to: "em", text: "a?" });
  return r;
}

for (const reason of [DRAFT, "pane shows no empty prompt"])
  test(`a wake refused for "${reason}" opens one request at 15 minutes`, async () => {
    const r = waiting(reason);
    await r.pass();
    r.clock.advance(14 * MIN);
    await r.pass();
    expect(requests(r)).toHaveLength(0);
    r.clock.advance(1 * MIN);
    await r.pass();
    expect(requests(r)).toHaveLength(1);
    expect(requests(r)[0]?.what).toContain(reason);
    expect(requests(r)[0]?.what).not.toContain("pane capture");
    for (let n = 0; n < 10; n++) {
      r.clock.advance(MIN);
      await r.pass();
    }
    expect(requests(r)).toHaveLength(1);
    expect(r.typed).toHaveLength(0);
  });

for (const reason of [
  "session is busy",
  "the session waits for its provider's usage limit to reset",
])
  test(`a wake refused for "${reason}" opens no request`, async () => {
    const r = waiting(reason);
    for (let n = 0; n < 60; n++) {
      await r.pass();
      r.clock.advance(MIN);
    }
    expect(requests(r)).toHaveLength(0);
  });

test("a typed wake closes the request", async () => {
  const r = waiting(DRAFT);
  await r.pass();
  r.clock.advance(15 * MIN);
  await r.pass();
  expect(requests(r)).toHaveLength(1);
  r.refuse.on = false;
  await r.pass();
  expect(lines(r)).toHaveLength(1);
  expect(requests(r)).toHaveLength(0);
});

test("an ack of the message that waited closes the request", async () => {
  const r = waiting(DRAFT);
  await r.pass();
  r.clock.advance(15 * MIN);
  await r.pass();
  expect(requests(r)).toHaveLength(1);
  r.store.ackMessages(
    r.store.pendingMessages(["em", "s-em"]).map((m) => m.id),
    ["em", "s-em"],
  );
  await r.pass();
  expect(requests(r)).toHaveLength(0);
});

test("a request that a triage verdict opened stays open after a typed wake", async () => {
  const r = cosRig();
  r.addEm();
  const em = r.store.newestSessionNamed("em");
  if (em === null) throw new Error("no em");
  openCosStuck(r.store, em, "triage", "asking");
  r.store.addMessage({ kind: "session-tell", type: "ask", from: "tl:p", to: "em", text: "a?" });
  await r.pass();
  expect(lines(r)).toHaveLength(1);
  expect(requests(r)).toHaveLength(1);
});
