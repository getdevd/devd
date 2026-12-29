/** One wait of a session is one `tick.wait-stop`, whether the intent or the exit writes it first. */
import { expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { tempDir } from "../../helpers/tmp.ts";

const VID = "00000000-0000-4000-8000-0000000000f2";

function verifierWaiting() {
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(`${tempDir()}/d.db`, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  insertOpen(store, {
    session_id: VID,
    name: "ver:A-1",
    role: "engineer",
    verifier: true,
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: VID,
    cwd: "/w",
    status: "running",
    started_at: 1_000,
  });
  store.setWait(VID, "x", 60, "reply:7");
  return store;
}

test("the waiting exit of a verifier adds no second stop after the intent of the same wait", () => {
  const store = verifierWaiting();
  const row = store.getSession(VID);
  store.appendEvent("tick.wait-stop", {
    session: VID,
    card: "A-1",
    project: "p",
    until: null,
    reason: "x",
    started: row?.wait_started_at ?? null,
    rule: "waiting",
    condition: { kind: "reply", ref: "7" },
  });
  store.recordSessionExit(VID, "stop", undefined, undefined, { name: "waiting", why: "x" });
  expect(store.eventsOfKind("tick.wait-stop")).toHaveLength(1);
});

test("the waiting exit of a verifier with no intent writes the one stop", () => {
  const store = verifierWaiting();
  store.recordSessionExit(VID, "stop", undefined, undefined, { name: "waiting", why: "x" });
  expect(store.eventsOfKind("tick.wait-stop")).toHaveLength(1);
});
