import { expect, test } from "bun:test";
import { deliveryText, resumeInstruction } from "../../../src/messages/render.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { sendWorld } from "../../helpers/send.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("the delivery text shows re <id> only for a message with reply_to", () => {
  const { store, send } = sendWorld();
  const first = send("ask", "em", "tl:a");
  const reply = send("message", "tl:a", "em", first);
  const plain = send("message", "tl:a", "em");
  const rows = [reply, plain].map((id) => store.getMessage(id));
  const lines = deliveryText(rows.flatMap((r) => (r === null ? [] : [r]))).split("\n");
  expect(lines.find((l) => l.includes(`id ${reply}`))).toContain(`re ${first}`);
  expect(lines.find((l) => l.includes(`id ${plain}`))).not.toContain(" re ");
});

const ID = "s-1";
const UNRESOLVED = "Authority for these pending instructions is unresolved";

function engineerWorld(resume: Record<string, unknown>, auto = false) {
  const world = sendWorld();
  insertOpen(world.store, {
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
  world.store.appendEvent("session.resume", { session: ID, ...resume });
  if (auto) world.store.appendEvent("session.auto-resume", { session: ID, cause: "cap" });
  return world;
}

function rendered(world: ReturnType<typeof sendWorld>, from: string): string {
  const id = world.send("message", from, "eng:A-1");
  const row = world.store.getMessage(id);
  if (row === null) throw new Error("no row");
  return deliveryText([row], resumeInstruction(world.store, ID));
}

test("an automatic resume with no continuation adds no unresolved-authority line", () => {
  const world = engineerWorld({}, true);
  expect(resumeInstruction(world.store, ID)).toBeUndefined();
  expect(rendered(world, "tl:p")).not.toContain(UNRESOLVED);
});

test("a malformed continuation still marks the instruction unresolved", () => {
  const world = engineerWorld({ continuation: "oops" }, true);
  expect(resumeInstruction(world.store, ID)).toBeNull();
  expect(rendered(world, "tl:p")).toContain(UNRESOLVED);
});

test("a TL answer after an automatic resume renders as from the TL, not unresolved", () => {
  const world = engineerWorld({}, true);
  const ask = world.send("ask", "eng:A-1", "tl:p");
  const reply = world.store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "tl:p",
    to: "eng:A-1",
    text: "Use option two",
    reply_to: ask,
  });
  const row = world.store.getMessage(reply);
  if (row === null) throw new Error("no row");
  const text = deliveryText([row], resumeInstruction(world.store, ID));
  expect(text).toContain(`- from tl:p, id ${reply} re ${ask}: Use option two`);
  expect(text).not.toContain(UNRESOLVED);
});

test("a valid continuation renders as before", () => {
  const world = engineerWorld({ continuation: { actor: "tl:p", instruction: "go on" } });
  const text = rendered(world, "tl:p");
  expect(text).toContain("Current resume instruction (verified caller tl:p): go on");
  expect(text).toContain("Consider the pending messages alongside this instruction");
  expect(text).not.toContain(UNRESOLVED);
});

test("a manual resume with no continuation keeps the unresolved-authority line", () => {
  const world = engineerWorld({});
  expect(resumeInstruction(world.store, ID)).toBeNull();
  expect(rendered(world, "tl:p")).toContain(UNRESOLVED);
});
