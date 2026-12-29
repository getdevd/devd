import { expect, test } from "bun:test";
import type { MessageRow } from "../../../src/core/store.ts";
import { deliveryText, resumeInstruction } from "../../../src/messages/render.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { sendWorld } from "../../helpers/send.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "s-1";
const LABEL = "(before the current resume)";
const PRECEDENCE = "takes precedence over them";

function world(resume: Record<string, unknown>) {
  const w = sendWorld();
  insertOpen(w.store, {
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: 1_000,
  });
  w.store.appendEvent("session.resume", { session: ID, ...resume });
  const at = w.store.sessionEvents(ID).at(-1)?.at ?? 0;
  const msg = (text: string, createdAt: number, from = "tl:p"): MessageRow => ({
    id: createdAt,
    type: "message",
    from_addr: from,
    to_addr: "eng:A-1",
    text,
    reply_to: null,
    created_at: createdAt,
    acked_at: null,
  });
  return { w, at, msg };
}

const GOOD = { continuation: { actor: "tl:p", instruction: "go on" } };

test("an old pause message is listed in full with the label and the precedence line", () => {
  const { w, at, msg } = world(GOOD);
  const text = deliveryText(
    [msg("pause now, wait for the long tail text", at - 5)],
    resumeInstruction(w.store, ID),
  );
  expect(text).toContain(`${LABEL}: pause now, wait for the long tail text`);
  expect(text).toContain(PRECEDENCE);
});

test("a newer message and a newer stop have no label and no precedence line", () => {
  const { w, at, msg } = world(GOOD);
  const text = deliveryText(
    [msg("stop everything", at + 5), msg("more", at + 6)],
    resumeInstruction(w.store, ID),
  );
  expect(text).not.toContain(LABEL);
  expect(text).not.toContain(PRECEDENCE);
});

test("one old and one newer message are both listed in order", () => {
  const { w, at, msg } = world(GOOD);
  const text = deliveryText(
    [msg("old one", at - 1), msg("new one", at + 1)],
    resumeInstruction(w.store, ID),
  );
  expect(text.indexOf("old one")).toBeGreaterThan(-1);
  expect(text.indexOf("new one")).toBeGreaterThan(text.indexOf("old one"));
  expect(text.split("\n").find((l) => l.includes("old one"))).toContain(LABEL);
  expect(text.split("\n").find((l) => l.includes("new one"))).not.toContain(LABEL);
});

test("with no valid continuation no label and no precedence line appear", () => {
  const { w, at, msg } = world({ continuation: "oops" });
  const text = deliveryText([msg("old one", at - 1)], resumeInstruction(w.store, ID));
  expect(text).not.toContain(LABEL);
  expect(text).not.toContain(PRECEDENCE);
});
