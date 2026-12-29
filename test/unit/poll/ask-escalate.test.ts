import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { pollOnce } from "../../../src/poll/poll.ts";
import { homeWith } from "../../helpers/hq-world.ts";
import { liveSender } from "../../helpers/live-sender.ts";
import { tempDir } from "../../helpers/tmp.ts";

function num(v: unknown): number {
  if (typeof v !== "number") throw new Error("not a number");
  return v;
}

const MIN = 60_000;
const T0 = 1_800_000_000_000;

function rig(minutes: { tl?: number; em?: number; lead?: number } = {}) {
  const path = join(tempDir(), "devd.db");
  const clock = new FakeClock(T0);
  const open = (): Store => {
    const s = Store.open(path, clock);
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };
  let store = open();
  const home = homeWith({
    machines: { hq: { slots: 4 } },
    projects: { devd: { repo: tempDir() } },
  });
  const loaded = loadConfig(join(home, ".devd", "config.json"));
  if (!loaded.ok) throw new Error("config");
  // Set after the load, so a base without the `ask` setting fails by assertion, not at load.
  const config = { ...loaded.value, ask: { escalate_minutes: minutes } };
  return {
    clock,
    config,
    get store() {
      return store;
    },
    reload() {
      store.close();
      store = open();
    },
    async poll(atMin: number, reload = false) {
      clock.advance(Math.round(T0 + atMin * MIN - clock.now()));
      await pollOnce({
        store,
        clock,
        config,
        env: {},
        tracker: () => {
          throw new Error("no tracker");
        },
      });
      if (reload) this.reload();
    },
    asks: () =>
      store
        .messagesOf(["em", "lead", "owner"])
        .filter((m) => m.type === "ask" && m.text.startsWith("escalated")),
    events: () => store.eventsOfKind("ask.escalated"),
  };
}

const ask = (r: ReturnType<typeof rig>, to = "tl:devd", from = "eng:MOX-1") => {
  liveSender(r.store, from);
  return r.store.addMessage({ kind: "session-ask", type: "ask", from, to, text: "which way?" });
};

describe("ask escalation", () => {
  test("escalates one level at 31 minutes, not at 29", async () => {
    const r = rig();
    const id = ask(r);
    await r.poll(29);
    expect(r.asks()).toHaveLength(0);
    await r.poll(31);
    const [up] = r.asks();
    expect(up?.to_addr).toBe("em");
    expect(up?.text).toContain(`ask ${id}`);
    expect(r.events().map((e) => e.data.level)).toEqual(["em"]);
    await r.poll(32);
    expect(r.asks()).toHaveLength(1);
  });

  test("walks tl, em, lead, owner; each hop from the ask before it", async () => {
    const r = rig();
    ask(r);
    await r.poll(30);
    await r.poll(61, true);
    expect(r.asks().map((m) => m.to_addr)).toEqual(["em", "lead"]);
    await r.poll(90);
    expect(r.asks()).toHaveLength(2);
    await r.poll(91);
    await r.poll(92);
    expect(r.asks().map((m) => m.to_addr)).toEqual(["em", "lead", "owner"]);
    const owner = r.store.messagesOf(["lead"]).find((m) => m.to_addr === "owner");
    const push = r.store.eventsOfKind("owner.push-class").at(-1);
    expect(push?.data.message).toBe(owner?.id);
    expect(push?.data.class).toBe("BLOCKED");
    expect(push?.data.owner_must_clear).toBe(true);
    await r.poll(500, true);
    await r.poll(900, true);
    expect(r.events()).toHaveLength(3);
  });

  test("exact timing, measured from the ask before", async () => {
    const r = rig();
    ask(r);
    // Each hop is due 30 minutes after the ask before it was stored.
    let stored = T0;
    for (const hop of [1, 2, 3]) {
      await r.poll((stored - T0 + 30 * MIN - 1000) / MIN);
      expect(r.asks()).toHaveLength(hop - 1);
      await r.poll((stored - T0 + 30 * MIN) / MIN);
      expect(r.asks()).toHaveLength(hop);
      stored = r.clock.now();
    }
    expect(r.asks().map((m) => m.to_addr)).toEqual(["em", "lead", "owner"]);
  });

  test("an answered ask is not escalated", async () => {
    const r = rig();
    const id = ask(r);
    r.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "tl:devd",
      to: "eng:MOX-1",
      text: "left",
      reply_to: id,
    });
    await r.poll(31);
    expect(r.asks()).toHaveLength(0);
  });

  test("a direct session-to-session answer prevents escalating the original ask", async () => {
    const r = rig();
    const id = ask(r, "tl:devd", "engineer-session-id");
    expect(r.store.answerMessage(id, "lead-session-id", "already answered").ok).toBe(true);
    await r.poll(31);
    expect(r.asks()).toHaveLength(0);
  });

  test("an ask to em goes to lead, to lead goes to owner, to owner stays", async () => {
    const r = rig();
    ask(r, "em", "tl:devd");
    ask(r, "lead", "em");
    ask(r, "owner", "lead");
    await r.poll(31, true);
    expect(r.events().map((e) => e.data.level)).toEqual(["lead", "owner"]);
    expect(r.store.messagesOf(["owner"]).filter((m) => m.from_addr === "owner")).toHaveLength(0);
  });

  test("an answer at each level is copied up and stops later levels", async () => {
    for (const level of ["em", "lead", "owner"]) {
      const r = rig();
      const first = ask(r);
      await r.poll(31);
      await r.poll(62);
      await r.poll(93);
      const chain = r.events().map((e) => ({ from: num(e.data.message), ask: num(e.data.ask) }));
      expect(chain).toHaveLength(3);
      const target = chain.find((_c, i) => ["em", "lead", "owner"][i] === level);
      const child = r.store.getMessage(target?.ask ?? 0);
      r.store.addMessage({
        kind: "session-answer",
        type: "message",
        from: child?.to_addr ?? "",
        to: child?.from_addr ?? "",
        text: "answer",
        reply_to: child?.id ?? 0,
      });
      const before = r.events().length;
      for (const m of [95, 121, 181]) await r.poll(m, true);
      expect(r.events()).toHaveLength(before);
      expect(r.store.answerTo(first)?.text).toBe("answer");
      expect(r.store.answerTo(first)?.from_addr).toBe("tl:devd");
    }
  });

  test("an answer to the em ask stops the later levels before they exist", async () => {
    const r = rig();
    ask(r);
    await r.poll(31, true);
    const [up] = r.asks();
    expect(up?.to_addr).toBe("em");
    r.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "em",
      to: "tl:devd",
      text: "settled",
      reply_to: up?.id ?? 0,
    });
    for (const m of [62, 93, 124, 400]) await r.poll(m, true);
    expect(r.asks().map((m) => m.to_addr)).toEqual(["em"]);
    expect(r.events()).toHaveLength(1);
  });

  test("a direct answer to an ancestor stops the chain, one copy each", async () => {
    for (const answered of [0, 1, 2]) {
      const r = rig();
      const ids = [ask(r)];
      await r.poll(31);
      await r.poll(62);
      for (const e of r.events()) ids.push(num(e.data.ask));
      const target = r.store.getMessage(ids[answered] ?? 0);
      r.store.addMessage({
        kind: "session-answer",
        type: "message",
        from: target?.to_addr ?? "",
        to: target?.from_addr ?? "",
        text: "done",
        reply_to: target?.id ?? 0,
      });
      for (let i = 0; i < 10; i++) await r.poll(100 + i * 40, true);
      expect(r.events()).toHaveLength(2);
      for (let i = 0; i <= answered; i++)
        expect(
          r.store.messagesOf(["tl:devd", "em", "lead"]).filter((m) => m.reply_to === ids[i]),
        ).toHaveLength(1);
    }
  });

  test("a failed event write leaves no ask; the next poll stores one", async () => {
    const r = rig();
    ask(r);
    const real = r.store.appendEvent.bind(r.store);
    r.store.appendEvent = (kind, data) => {
      if (kind === "ask.escalated") throw new Error("disk");
      return real(kind, data);
    };
    await r.poll(31);
    expect(r.asks()).toHaveLength(0);
    r.store.appendEvent = real;
    await r.poll(32);
    expect(r.asks()).toHaveLength(1);
    expect(r.events()).toHaveLength(1);
  });

  test("an answer is copied once to an ask whose level has left the config", async () => {
    const r = rig();
    const first = ask(r);
    await r.poll(31);
    const [up] = r.asks();
    r.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "em",
      to: "tl:devd",
      text: "answer",
      reply_to: up?.id ?? 0,
    });
    r.config.projects = {};
    for (const m of [32, 33, 34, 95]) await r.poll(m, true);
    const copies = r.store.answersToMany([first]);
    expect(copies.map((m) => [m.from_addr, m.to_addr, m.text])).toEqual([
      ["tl:devd", "eng:MOX-1", "answer"],
    ]);
  });

  test("the wait is a config value per level", async () => {
    const r = rig({ em: 10 });
    ask(r, "em", "tl:devd");
    ask(r, "tl:devd");
    await r.poll(9);
    expect(r.asks()).toHaveLength(0);
    await r.poll(11);
    expect(r.asks().map((m) => m.to_addr)).toEqual(["lead"]);
    await r.poll(29);
    expect(r.events()).toHaveLength(1);
    await r.poll(31);
    expect(r.events()).toHaveLength(2);
  });
});
