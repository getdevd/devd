/** A blocker held by the chief of staff and the page to publish wake it; other notices wait. */
import { expect, test } from "bun:test";
import { cosRig, T0 } from "../../helpers/cos-rig.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SEC = 1000;
const lines = (r: ReturnType<typeof cosRig>) => r.typed.filter((x) => x.text === "audit loop");

/** Opens a blocker held by em, as an escalation does, and stores its message. */
function escalate(r: ReturnType<typeof cosRig>, card: string, close = false) {
  const { blocker } = r.store.openBlocker({
    card,
    project: "p",
    cause: "a cause",
    detail: "",
    remedy_kind: "none",
    remedy: "",
    recheck: JSON.stringify({ kind: "holder-answer" }),
    holder: "em",
  });
  r.store.addDevdMessage({
    kind: "blocker-em",
    type: "message",
    from: "devd",
    to: "em",
    card_id: card,
    text: `blocker ${blocker.id} on ${card}`,
  });
  if (close) r.store.closeBlocker(blocker.id, "fixed", "em-answer");
}

/** A Codex session gets no page-publish message, so only the blocker messages can wake it. */
function addCodexEm(r: ReturnType<typeof cosRig>) {
  r.store.insertSession({
    session_id: "s-em",
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "codex",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: T0,
  });
}

const later = async (r: ReturnType<typeof cosRig>, sec: number) => {
  r.clock.advance(sec * SEC);
  await r.pass();
};

test("one new blocker message types one line; a second pass types none", async () => {
  const r = cosRig();
  addCodexEm(r);
  escalate(r, "A-1");
  await r.pass();
  expect(lines(r)).toHaveLength(1);
  await later(r, 60);
  expect(lines(r)).toHaveLength(1);
});

test("three blocker messages in one pass give one line", async () => {
  const r = cosRig();
  addCodexEm(r);
  for (const c of ["A-1", "A-2", "A-3"]) escalate(r, c);
  await r.pass();
  expect(lines(r)).toHaveLength(1);
});

test("a page-publish message gives one line", async () => {
  const r = cosRig();
  r.addEm();
  r.store.addDevdMessage({
    kind: "page-publish",
    type: "message",
    from: "devd",
    to: "em",
    text: "Publish this digest page",
  });
  await r.pass();
  expect(lines(r)).toHaveLength(1);
  await later(r, 60);
  expect(lines(r)).toHaveLength(1);
});

test("a closed blocker, a reminder and a day with nothing new type none", async () => {
  const r = cosRig();
  addCodexEm(r);
  escalate(r, "A-1", true);
  r.store.addDevdMessage({
    kind: "owner-reminder",
    type: "message",
    from: "devd",
    to: "em",
    text: "a reminder",
  });
  await r.pass();
  await later(r, 24 * 3600);
  expect(lines(r)).toHaveLength(0);
});

test("a refused wake is tried again on the next pass", async () => {
  const r = cosRig();
  addCodexEm(r);
  escalate(r, "A-1");
  r.refuse.on = true;
  await r.pass();
  expect(lines(r)).toHaveLength(0);
  r.refuse.on = false;
  await later(r, 60);
  expect(lines(r)).toHaveLength(1);
});

test("a closed blocker does not wake when another blocker of its card is open", async () => {
  const r = cosRig();
  addCodexEm(r);
  escalate(r, "A-1", true);
  r.store.openBlocker({
    card: "A-1",
    project: "p",
    cause: "another cause",
    detail: "",
    remedy_kind: "none",
    remedy: "",
    recheck: JSON.stringify({ kind: "holder-answer" }),
    holder: "em",
  });
  await r.pass();
  expect(lines(r)).toHaveLength(0);
});
