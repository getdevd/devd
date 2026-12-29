/** `chief_of_staff.alone` makes `em` the reader of what is sent to a tech lead or to `ops`. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { chiefAlone, standInAddresses } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const projects = { devd: {} };
const machines = {};

function rig(config: object) {
  const opened = Store.openAt(
    join(tempDir(), "devd.db"),
    { projects, ...config },
    new FakeClock(1_800_000_000_000),
  );
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

function sendAll(store: Store) {
  const ask = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "eng:X-1",
    to: "tl:devd",
    text: "ask lead",
  });
  const ops = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "eng:X-1",
    to: "ops",
    text: "ask ops",
  });
  const tell = store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "eng:X-2",
    to: "tl:devd",
    text: "tell lead",
  });
  const ended = store.addDevdMessage({
    kind: "engineer-ended-blocked",
    type: "message",
    from: "devd",
    to: "tl:devd",
    text: "X-1 ended (blocked: see ask 1)",
  });
  return { ask, ops, tell, ended };
}

describe("chiefAlone", () => {
  test("the key wins; without it a one-machine install is alone", () => {
    expect(chiefAlone({})).toBe(true);
    expect(chiefAlone({ machines })).toBe(false);
    expect(chiefAlone({ machines, chief_of_staff: { alone: true } })).toBe(true);
    expect(chiefAlone({ chief_of_staff: { alone: false } })).toBe(false);
    expect(chiefAlone({ machines, chief_of_staff: {} })).toBe(false);
  });

  test("standInAddresses follows it", () => {
    const alone = { projects, machines, chief_of_staff: { alone: true } };
    expect(standInAddresses(alone)).toEqual(["tl:devd", "ops"]);
    expect(standInAddresses({ projects, machines })).toEqual([]);
    expect(standInAddresses({ projects, chief_of_staff: { alone: false } })).toEqual([]);
  });
});

describe("em with machines and chief_of_staff.alone", () => {
  test("lists each ask and message once, and stores the Engineer-ended notice read", () => {
    const store = rig({ machines, chief_of_staff: { alone: true } });
    const m = sendAll(store);
    expect(store.pendingMessages(["em"]).map((r) => r.id)).toEqual([m.ask, m.ops, m.tell]);
    expect(store.getMessage(m.ended)?.acked_at).not.toBeNull();
  });

  test("a new card blocker has em as its owner", () => {
    const store = rig({ machines, chief_of_staff: { alone: true } });
    const { blocker } = store.openBlocker({
      card: "X-1",
      project: "devd",
      cause: "c",
      detail: "d",
      remedy_kind: "config",
      remedy: "r",
      recheck: JSON.stringify({ kind: "holder-answer" }),
      stage: "todo",
      fixture: false,
      kind: "card",
    });
    expect(blocker.owner).toBe("em");
  });

  test("a message of a session or of the owner to a stand-in address stays unread", () => {
    const store = rig({ machines, chief_of_staff: { alone: true } });
    const id = store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "tl:devd",
      text: "hello",
    });
    expect(store.pendingMessages(["em"]).map((r) => r.id)).toEqual([id]);
  });
});

describe("em with machines and no key", () => {
  test("lists none of them, and the notice stays unread for the lead", () => {
    const store = rig({ machines });
    const m = sendAll(store);
    expect(store.pendingMessages(["em"])).toEqual([]);
    expect(store.getMessage(m.ended)?.acked_at).toBeNull();
    expect(store.pendingMessages(["tl:devd"]).map((r) => r.id)).toContain(m.ended);
  });

  test("a new card blocker has the lead as its owner", () => {
    const store = rig({ machines });
    const { blocker } = store.openBlocker({
      card: "X-1",
      project: "devd",
      cause: "c",
      detail: "d",
      remedy_kind: "config",
      remedy: "r",
      recheck: JSON.stringify({ kind: "holder-answer" }),
      stage: "todo",
      fixture: false,
      kind: "card",
    });
    expect(blocker.owner).toBe("tl:devd");
  });
});
