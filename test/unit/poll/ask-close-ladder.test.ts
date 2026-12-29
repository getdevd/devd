/**
 * The escalation ladder closes asks before it decides: a closed ask is never escalated, an
 * answer to a copy reaches every ask of its chain in the same pass, and an Engineer's ask by
 * session id is settled once that session's card is Done.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type Config, loadConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { pollOnce } from "../../../src/poll/poll.ts";
import { homeWith } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const T0 = 1_800_000_000_000;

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
  const config: Config = {
    ...loaded.value,
    connections: {
      c1: {
        kind: "linear",
        workspace: "w",
        team: "t",
        api_key_env: "KEY",
        states: { ready: "Ready", in_progress: "WIP", in_review: "Review", done: "Done" },
      },
    },
  };
  return {
    store,
    async poll(atMin: number) {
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
    },
    session(id: string, name: string, role: "tl" | "engineer", card: string | null, gone: boolean) {
      store.insertSession({
        session_id: id,
        name,
        role,
        card_id: card,
        project: "devd",
        machine: "hq",
        runtime: "claude",
        handle: `h-${id}`,
        cwd: "/r",
        status: "running",
        started_at: 1,
      });
      if (gone) store.recordSessionExit(id, role === "engineer" ? "blocked" : null);
    },
    state(card: string, name: string) {
      store.upsertTrackerCard({
        connection: "c1",
        linear_id: LinearId.parse(card),
        title: "t",
        state_id: "s",
        state_name: name,
        url: "",
        refreshed_at: 1,
      });
    },
    copies: (of: number) =>
      store.eventsOfKind("ask.escalated").filter((e) => e.data.message === of),
    reason: (id: number) => store.getMessage(id)?.close_reason ?? null,
    closedAt: (id: number) => store.getMessage(id)?.closed_at ?? null,
  };
}

describe("the ladder and closed asks", () => {
  test("an ask closed as sender-gone or answered is not escalated; a due open ask is", async () => {
    const r = rig();
    r.session("tl-1", "tl:devd", "tl", null, true);
    const gone = r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl-1",
      to: "em",
      text: "which way?",
    });
    const answered = r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:MOX-2",
      to: "tl:devd",
      text: "left or right?",
    });
    r.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:devd",
      to: "eng:MOX-2",
      text: "left",
    });
    const open = r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:MOX-1",
      to: "tl:devd",
      text: "up or down?",
    });
    await r.poll(31);
    expect(r.reason(gone)).toBe("sender-gone");
    expect(r.reason(answered)).toBe("answered");
    expect(r.copies(gone)).toEqual([]);
    expect(r.copies(answered)).toEqual([]);
    expect(r.copies(open)).toHaveLength(1);
    expect(r.reason(open)).toBeNull();
  });

  test("an answer to the second copy reaches the first copy and the ask in the same pass", async () => {
    const r = rig();
    const ask = r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:MOX-1",
      to: "tl:devd",
      text: "up or down?",
    });
    await r.poll(31);
    const c1 = Number(r.copies(ask)[0]?.data.ask);
    await r.poll(62);
    const c2 = Number(r.copies(c1)[0]?.data.ask);
    expect(r.store.getMessage(c2)?.to_addr).toBe("lead");
    r.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "lead",
      to: "em",
      text: "down",
      reply_to: c2,
    });
    await r.poll(63);
    expect([ask, c1, c2].map(r.reason)).toEqual(["answered", "answered", "answered"]);
    expect(r.store.messagesOf(["eng:MOX-1"]).some((m) => m.reply_to === ask)).toBe(true);
    expect(r.store.messagesOf(["tl:devd"]).some((m) => m.reply_to === c1)).toBe(true);
    const before = [ask, c1, c2].map(r.closedAt);
    const count = r.store.maxMessageId();
    await r.poll(200);
    expect([ask, c1, c2].map(r.closedAt)).toEqual(before);
    expect(r.store.maxMessageId()).toBe(count);
    expect(r.store.eventsOfKind("ask.escalated")).toHaveLength(2);
  });

  test("settle on an ask that is also answered records answered", () => {
    const r = rig();
    const ask = r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:MOX-1",
      to: "tl:devd",
      text: "up?",
    });
    r.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:devd",
      to: "eng:MOX-1",
      text: "yes",
    });
    r.store.settleAsk(ask);
    expect(r.reason(ask)).toBe("answered");
    r.store.settleAsk(ask);
    expect(r.reason(ask)).toBe("answered");
  });

  test("an Engineer's ask by session id is settled once its card is Done", async () => {
    const r = rig();
    r.session("e-9", "eng:MOX-9", "engineer", "MOX-9", true);
    r.session("e-8", "eng:MOX-8", "engineer", "MOX-8", true);
    r.state("MOX-9", "Done");
    r.state("MOX-8", "Review");
    const done = r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "e-9",
      to: "tl:devd",
      text: "which?",
    });
    const waits = r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "e-8",
      to: "tl:devd",
      text: "which?",
    });
    await r.poll(31);
    expect(r.reason(done)).toBe("settled");
    expect(r.copies(done)).toEqual([]);
    expect(r.reason(waits)).toBeNull();
    const settled = r.store.eventsOfKind("ask.settled").map((e) => e.data.message);
    expect(settled).toEqual([done]);
    expect(r.store.unansweredAsksFrom(["e-8", "eng:MOX-8"]).map((a) => a.id)).toEqual([waits]);
  });
});
