/** The poll does not escalate an unanswered ask that the card state has settled. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { pollOnce } from "../../../src/poll/poll.ts";
import { homeWith } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const T0 = 1_800_000_000_000;
const SHA = "c".repeat(40);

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
  const escalated = () => store.eventsOfKind("ask.escalated");
  const ask = () =>
    store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:MOX-1",
      to: "tl:devd",
      text: "cap reached",
    });
  return { clock, store, poll, escalated, ask };
}

describe("a settled ask is not escalated", () => {
  test("an open ask on an unlanded card escalates once", async () => {
    const r = rig();
    r.ask();
    await r.poll(31);
    await r.poll(32);
    expect(r.escalated()).toHaveLength(1);
  });

  test("a card that landed after the ask", async () => {
    const r = rig();
    r.ask();
    r.store.recordLanding(CardId.parse("MOX-1"), SHA);
    await r.poll(31);
    expect(r.escalated()).toHaveLength(0);
  });

  test("replay: ask, cap raise, landing, next poll writes no escalation", async () => {
    const r = rig();
    r.ask();
    await r.poll(5);
    r.store.appendEvent("card.blocked", { card: "MOX-1", reason: "cap" });
    r.store.appendEvent("review.cap-raised", { card: "MOX-1", cap: 6, budget: "fix" });
    r.store.recordLanding(CardId.parse("MOX-1"), SHA);
    await r.poll(31);
    await r.poll(62);
    expect(r.escalated()).toHaveLength(0);
    expect(r.store.messagesOf(["em", "lead", "owner"])).toEqual([]);
  });

  test("a cap raised after the ask with no newer block settles it", async () => {
    const r = rig();
    r.ask();
    r.store.appendEvent("card.blocked", { card: "MOX-1", reason: "cap" });
    r.clock.advance(1_000);
    r.store.appendEvent("review.cap-raised", { card: "MOX-1", cap: 6, budget: "fix" });
    await r.poll(31);
    expect(r.escalated()).toHaveLength(0);
  });
});
