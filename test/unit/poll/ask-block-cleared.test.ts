/** The poll does not escalate a stuck ask after a resume cleared the block it reported. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { pollOnce } from "../../../src/poll/poll.ts";
import { homeWith } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const T0 = 1_800_000_000_000;
const ME = "eng:MOX-1";
const REASON = "the staging login fails with 403";

function rig() {
  const clock = new FakeClock(T0);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const home = homeWith({
    machines: { hq: { slots: 4 } },
    projects: { devd: { repo: tempDir() } },
  });
  const loaded = loadConfig(join(home, ".devd", "config.json"));
  if (!loaded.ok) throw new Error("config");
  const poll = async (atMin: number) => {
    clock.advance(Math.round(T0 + atMin * MIN - clock.now()));
    await pollOnce({
      store,
      clock,
      config: loaded.value,
      env: {},
      tracker: () => {
        throw new Error("no tracker");
      },
    });
  };
  /** Stores an ask as `devd stuck` does: the reason plus the card line, then the pointer event. */
  const ask = (reason: string, session = ME) => {
    const id = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: ME,
      to: "tl:devd",
      text: `${reason}\nCard: MOX-1; project: devd`,
    });
    store.appendEvent("ask.sent", { session, ask: id });
    return id;
  };
  const block = (reason: string, session = ME) =>
    store.appendEvent("card.blocked", { card: "MOX-1", session, reason });
  const unblock = (session = ME) =>
    store.appendEvent("card.unblocked", { card: "MOX-1", session, by: "tl:devd", answer: "go" });
  const escalatedAsks = () => store.eventsOfKind("ask.escalated").map((e) => e.data.message);
  const closed = (id: number) => store.getMessage(id)?.closed_at != null;
  return { store, poll, ask, block, unblock, escalatedAsks, closed };
}

describe("a stuck ask whose block is cleared", () => {
  test("is closed and not escalated", async () => {
    const r = rig();
    const id = r.ask(REASON);
    r.block(REASON);
    r.unblock();
    await r.poll(31);
    await r.poll(62);
    expect(r.escalatedAsks()).toEqual([]);
    expect(r.closed(id)).toBe(true);
  });

  test("escalates once when the block is not cleared", async () => {
    const r = rig();
    const id = r.ask(REASON);
    r.block(REASON);
    await r.poll(31);
    expect(r.escalatedAsks()).toEqual([id]);
  });

  test("a plain ask is not settled by a later block for another reason", async () => {
    const r = rig();
    const id = r.ask("which branch do I use?");
    r.block(REASON);
    r.unblock();
    await r.poll(31);
    expect(r.escalatedAsks()).toEqual([id]);
  });

  test("a plain ask whose text starts with the later block reason still escalates", async () => {
    const r = rig();
    const id = r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: ME,
      to: "tl:devd",
      text: `${REASON} and which branch do I use?`,
    });
    r.store.appendEvent("ask.sent", { session: ME, ask: id });
    r.block(REASON);
    r.unblock();
    await r.poll(31);
    expect(r.escalatedAsks()).toEqual([id]);
  });

  test("an escalation to the EM ends when the block is cleared later", async () => {
    const r = rig();
    const id = r.ask(REASON);
    r.block(REASON);
    await r.poll(31);
    expect(r.escalatedAsks()).toEqual([id]);
    const child = r.store.messagesOf(["em"]).at(-1);
    if (child === undefined) throw new Error("no escalation");
    r.unblock();
    await r.poll(62);
    await r.poll(120);
    expect(r.escalatedAsks()).toEqual([id]);
    expect(r.closed(id)).toBe(true);
    expect(r.closed(child.id)).toBe(true);
    expect(r.store.messagesOf(["lead", "owner"])).toEqual([]);
  });

  test("an unblock before the block does not count", async () => {
    const r = rig();
    const id = r.ask(REASON);
    r.unblock();
    r.block(REASON);
    await r.poll(31);
    expect(r.escalatedAsks()).toEqual([id]);
  });

  test("a block before the ask does not count", async () => {
    const r = rig();
    r.block(REASON);
    const id = r.ask(REASON);
    r.unblock();
    await r.poll(31);
    expect(r.escalatedAsks()).toEqual([id]);
  });

  test("a block with an empty reason does not count", async () => {
    const r = rig();
    const id = r.ask(REASON);
    r.block("");
    r.unblock();
    await r.poll(31);
    expect(r.escalatedAsks()).toEqual([id]);
  });

  test("an ask and a block that both have an empty reason do not match", async () => {
    const r = rig();
    const id = r.ask("");
    r.block("");
    r.unblock();
    await r.poll(31);
    expect(r.escalatedAsks()).toEqual([id]);
    expect(r.closed(id)).toBe(false);
  });

  test("events of another session do not count", async () => {
    const r = rig();
    const id = r.ask(REASON);
    r.block(REASON, "eng:MOX-2");
    r.unblock("eng:MOX-2");
    await r.poll(31);
    expect(r.escalatedAsks()).toEqual([id]);
  });

  test("a second block: the first ask is settled, the second escalates", async () => {
    const r = rig();
    const first = r.ask(REASON);
    r.block(REASON);
    r.unblock();
    const second = r.ask("the deploy key is missing");
    r.block("the deploy key is missing");
    await r.poll(31);
    expect(r.escalatedAsks()).toEqual([second]);
    expect(r.closed(first)).toBe(true);
    expect(r.closed(second)).toBe(false);
  });
});
