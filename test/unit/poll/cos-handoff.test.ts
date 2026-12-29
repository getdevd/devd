/** Code writes the chief of staff's handoff at the end of each loop; a restart reads it. */
import { expect, test } from "bun:test";
import { addOwnerNeed } from "../../../src/core/owner-need.ts";
import { CosHandoff, readCosHandoff } from "../../../src/poll/cos-handoff.ts";
import { cosRig, T0 } from "../../helpers/cos-rig.ts";

const SEC = 1000;

function tell(r: ReturnType<typeof cosRig>, text: string): number {
  return r.store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "em",
    text,
  });
}

test("after a loop the handoff parses and holds the state of the store", async () => {
  const r = cosRig();
  r.addEm();
  const first = tell(r, "one");
  const second = tell(r, "two");
  tell(r, "three");
  r.store.ackMessages([first, second], ["em", "s-em"]);
  const need = addOwnerNeed(r.store, {
    card: "A-1",
    what: "a key",
    env: null,
    machine: "hq",
    project: null,
    by: "ops",
  });
  await r.pass(false);
  r.clock.advance(60 * SEC);
  await r.pass(false);
  const file = readCosHandoff(r.dot);
  expect(CosHandoff.safeParse(file).success).toBe(true);
  const digest = r.store.messagesOf(["owner"]).filter((m) => m.from_addr === "em")[0];
  expect(file?.loop_at).toBe(T0);
  expect(file?.digest_id).toBe(digest?.id ?? -1);
  expect(file?.inbox_cursor).toBe(second);
  expect(file?.owner_need_ids).toEqual([need]);
  expect(file?.incidents).toEqual(["hq-unreachable"]);
});

test("after a restart the first inbox lists nothing at or below the cursor, and no digest repeats", async () => {
  const r = cosRig();
  r.addEm();
  const old = tell(r, "old, left unacked");
  const acked = tell(r, "read");
  r.store.ackMessages([acked], ["em", "s-em"]);
  const fresh = tell(r, "new");
  await r.pass();
  const digestsBefore = r.store.messagesOf(["owner"]).filter((m) => m.from_addr === "em");
  expect(digestsBefore).toHaveLength(1);
  // The session dies; the next pass starts it again.
  r.runner.status_.set("s-em", "stopped");
  r.store.recordSessionExit("s-em", null);
  r.clock.advance(60 * SEC);
  await r.pass();
  const em = r.store.getSession("s-em");
  expect(em?.status).toBe("running");
  // The publish message of the digest is newer than the cursor, so it stays for the new session.
  const pendingRows = r.store.pendingMessages(["em", "s-em"]);
  expect(pendingRows.filter((m) => m.message_kind === "page-publish")).toHaveLength(1);
  const pending = pendingRows.filter((m) => m.message_kind !== "page-publish").map((m) => m.id);
  expect(pending).toEqual([fresh]);
  expect(pending).not.toContain(old);
  // The next pass inside the interval sends no second digest.
  r.clock.advance(60 * SEC);
  await r.pass();
  expect(r.store.messagesOf(["owner"]).filter((m) => m.from_addr === "em")).toHaveLength(1);
});
