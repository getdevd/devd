import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { pollOnce } from "../../../src/poll/poll.ts";
import { homeWith } from "../../helpers/hq-world.ts";
import { liveSender } from "../../helpers/live-sender.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const T0 = 1_800_000_000_000;

function rig(em?: number) {
  const s = Store.open(join(tempDir(), "devd.db"), new FakeClock(T0));
  if (!s.ok) throw new Error(s.error.kind);
  const store = s.value;
  store.setOperatorOn(true);
  const clock = new FakeClock(T0);
  const home = homeWith({
    machines: { hq: { slots: 4 } },
    projects: { devd: { repo: tempDir() } },
  });
  const loaded = loadConfig(join(home, ".devd", "config.json"));
  if (!loaded.ok) throw new Error("config");
  const config =
    em === undefined ? loaded.value : { ...loaded.value, ask: { escalate_minutes: { em } } };
  const deps = {
    store,
    clock,
    config,
    env: {},
    tracker: () => {
      throw new Error("no tracker");
    },
  };
  return {
    store,
    async poll(atMin: number) {
      clock.advance(Math.round(T0 + atMin * MIN - clock.now()));
      await pollOnce(deps);
    },
    up: () =>
      store.messagesOf(["owner"]).filter((m) => m.type === "ask" && m.text.startsWith("escalated")),
  };
}

const ask = (r: ReturnType<typeof rig>, from: string) => {
  liveSender(r.store, from);
  return r.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from,
    to: "ops",
    text: "which way?",
  });
};

describe("ask at ops", () => {
  for (const from of ["8c1f2a6e-session-id", "tl:devd"]) {
    test(`from ${from} goes to the owner once after the em wait`, async () => {
      const r = rig();
      const id = ask(r, from);
      await r.poll(29);
      expect(r.up()).toHaveLength(0);
      await r.poll(31);
      expect(r.up()).toHaveLength(1);
      expect(r.up()[0]?.escalated_from).toBe(id);
      await r.poll(31 + 300);
      expect(r.up()).toHaveLength(1);
    });
  }

  test("the hop follows ask.escalate_minutes.em", async () => {
    const r = rig(5);
    ask(r, "8c1f2a6e-session-id");
    await r.poll(4);
    expect(r.up()).toHaveLength(0);
    await r.poll(5);
    expect(r.up()).toHaveLength(1);
  });

  test("an ask that ops answered goes nowhere", async () => {
    const r = rig();
    const id = ask(r, "8c1f2a6e-session-id");
    r.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "ops",
      to: "8c1f2a6e-session-id",
      text: "left",
      reply_to: id,
    });
    await r.poll(31);
    expect(r.up()).toHaveLength(0);
  });

  test("an ask that the answerer replied to goes nowhere", async () => {
    const r = rig();
    const id = ask(r, "8c1f2a6e-session-id");
    r.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "auto:ops",
      to: "8c1f2a6e-session-id",
      text: "decided",
      reply_to: id,
    });
    await r.poll(31);
    expect(r.up()).toHaveLength(0);
  });
});
