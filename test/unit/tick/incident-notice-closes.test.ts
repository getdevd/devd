/** A tick incident notice closes when its condition clears, and a ripe incident keeps its first notice. */
import { expect, test } from "bun:test";
import type { NewSession } from "../../../src/core/store.ts";
import { closeClearedIncidents } from "../../../src/tick/cos-incidents.ts";
import { cosRig } from "../../helpers/cos-rig.ts";

const WORLD = {
  connections: {
    one: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K1",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { devd: { repo: "/r/o/devd", connection: "one" } },
  // A standalone install has the chief of staff alone, and raises no ops-gone incident.
  chief_of_staff: { alone: false },
};

function seed() {
  const r = cosRig(WORLD);
  r.addEm();
  return r;
}

test("every open notice of a cleared incident closes, and an unrelated message stays open", () => {
  const r = seed();
  const ids = [1, 2, 3].map((n) => {
    const message = r.store.addDevdMessage({
      kind: "owner-decisions-open",
      type: "message",
      from: "poll",
      to: "em",
      text: `No Engineer runs ${n}`,
      message_class: "owner-decision",
    });
    r.store.appendEvent("tick.incident", { incident: "no-engineers", at: n, message });
    return message;
  });
  const other = r.store.addDevdMessage({
    kind: "owner-decisions-open",
    type: "message",
    from: "em",
    to: "em",
    text: "unrelated",
    message_class: "owner-decision",
  });
  closeClearedIncidents(r.store, [], r.clock.now());
  for (const id of ids) {
    const m = r.store.getMessage(id);
    expect(m?.closed_at).not.toBeNull();
    expect(m?.close_reason).toBe("settled");
  }
  expect(r.store.getMessage(other)?.closed_at).toBeNull();
  const cleared = r.store.eventsOfKind("tick.incident-cleared");
  expect(cleared).toHaveLength(1);
  expect(cleared[0]?.data).toMatchObject({ incident: "no-engineers", messages: ids });
});

test("a notice stays open while its incident holds", () => {
  const r = seed();
  const message = r.store.addDevdMessage({
    kind: "owner-decisions-open",
    type: "message",
    from: "poll",
    to: "em",
    text: "No Engineer runs",
    message_class: "owner-decision",
  });
  r.store.appendEvent("tick.incident", { incident: "no-engineers", at: 1, message });
  closeClearedIncidents(r.store, ["no-engineers"], r.clock.now());
  expect(r.store.getMessage(message)?.closed_at).toBeNull();
});

const ops = (id: string, status: "running" | "gone", startedAt: number): NewSession => ({
  session_id: id,
  name: id,
  role: "operator",
  card_id: null,
  project: null,
  machine: "hq",
  runtime: "claude",
  handle: id,
  cwd: "/w",
  status,
  started_at: startedAt,
});

const opsNotices = (r: ReturnType<typeof seed>) =>
  r.store
    .messagesOf(["em"])
    .filter((m) => m.from_addr === "poll" && m.text.startsWith("The ops session"));

test("a ripe incident with an open notice adds no second one, and the pass closes it when the condition clears", async () => {
  const r = seed();
  r.store.insertSession(ops("ops1", "gone", 1));
  await r.pass();
  r.clock.advance(60_000);
  await r.pass();
  expect(opsNotices(r)).toHaveLength(1);
  r.clock.advance(31 * 60_000);
  await r.pass();
  expect(opsNotices(r)).toHaveLength(1);
  expect(opsNotices(r)[0]?.closed_at).toBeNull();
  r.store.insertSession(ops("ops2", "running", 2));
  await r.pass();
  expect(opsNotices(r)[0]?.closed_at).not.toBeNull();
});

test("an open notice of the removed no-engineers incident closes as settled in the first pass", async () => {
  const r = seed();
  const message = r.store.addDevdMessage({
    kind: "owner-decisions-open",
    type: "message",
    from: "poll",
    to: "em",
    text: "No Engineer runs and a Todo card has waited more than 15 minutes.",
    message_class: "owner-decision",
  });
  r.store.appendEvent("tick.incident", { incident: "no-engineers", at: 1, message });
  await r.pass();
  expect(r.store.getMessage(message)?.close_reason).toBe("settled");
});
