import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type Config, loadConfig } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { pollOnce } from "../../../src/poll/poll.ts";
import { homeWith } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const T0 = 1_800_000_000_000;
const SHA = (c: string) => c.repeat(40);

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
    clock,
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
    sent: () =>
      store
        .messagesOf(["em"])
        .filter((m) => m.type === "ask" && m.text.startsWith("escalated"))
        .map((m) => m.text),
    ask: () =>
      store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "tl:devd",
        to: "tl:devd",
        text: "raise cap for MOX-9?",
      }),
    state(name: string) {
      store.upsertTrackerCard({
        connection: "c1",
        linear_id: LinearId.parse("MOX-9"),
        title: "t",
        state_id: "s",
        state_name: name,
        url: "",
        refreshed_at: 1,
      });
    },
    verdict(verdict: "PASS" | "FAIL", tree = "t1") {
      store.recordReviewVerdict({
        card_id: "MOX-9",
        base_commit: "b",
        head_tree: tree,
        round: 1,
        verdict,
        findings: "[]",
      });
    },
    tree(c: string) {
      store.putVerification({
        card_id: CardId.parse("MOX-9"),
        base_commit: SHA("a"),
        tree_id: SHA(c),
        passed: true,
        verified_at: store.eventsOfKind("x").length + c.charCodeAt(0),
        result: {},
      });
    },
  };
}

describe("settled asks", () => {
  test("an answered ask is not escalated and is closed as answered", async () => {
    const r = rig();
    const id = r.ask();
    r.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "tl:devd",
      to: "tl:devd",
      text: "yes",
      reply_to: id,
    });
    await r.poll(31);
    expect(r.sent()).toEqual([]);
    expect(r.store.getMessage(id)?.close_reason).toBe("answered");
    expect(r.store.eventsOfKind("ask.settled")).toEqual([]);
  });

  test("an ask for a Done card is not escalated and is marked settled", async () => {
    const r = rig();
    const id = r.ask();
    r.state("Done");
    await r.poll(31);
    expect(r.sent()).toEqual([]);
    expect(r.store.eventsOfKind("ask.settled").map((e) => e.data.message)).toEqual([id]);
  });

  test("a settled ask is never sent by a later poll", async () => {
    const r = rig();
    r.ask();
    r.state("Done");
    await r.poll(31);
    r.state("In Progress");
    await r.poll(100);
    expect(r.sent()).toEqual([]);
  });

  test("the re-escalation holds the current verdict", async () => {
    const r = rig();
    r.state("In Progress");
    r.ask();
    r.verdict("PASS");
    r.verdict("FAIL");
    await r.poll(31);
    expect(r.sent()[0]).toContain("verdict: FAIL");
  });

  test("the re-escalation holds the current tree id", async () => {
    const r = rig();
    r.state("In Progress");
    r.ask();
    r.tree("b");
    r.tree("c");
    await r.poll(31);
    expect(r.sent()[0]).toContain(`tree: ${SHA("c")}`);
  });

  test("a verdict without a tree says tree: unknown", async () => {
    const r = rig();
    r.ask();
    r.verdict("FAIL");
    await r.poll(31);
    expect(r.sent()[0]).toContain("verdict: FAIL");
    expect(r.sent()[0]).toContain("tree: unknown");
  });

  test("a tree without a verdict says verdict: unknown", async () => {
    const r = rig();
    r.ask();
    r.tree("b");
    await r.poll(31);
    expect(r.sent()[0]).toContain(`tree: ${SHA("b")}`);
    expect(r.sent()[0]).toContain("verdict: unknown");
  });
});

describe("ask subject and repeated hops", () => {
  test("an ask naming two cards is not settled by one Done card", async () => {
    const r = rig();
    r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:devd",
      to: "tl:devd",
      text: "MOX-9 needs MOX-8?",
    });
    r.state("Done");
    await r.poll(31);
    expect(r.store.eventsOfKind("ask.settled")).toEqual([]);
    expect(r.sent()).toHaveLength(1);
  });

  test("a further hop holds only the current status", async () => {
    const r = rig();
    r.ask();
    r.verdict("FAIL");
    await r.poll(31);
    r.verdict("PASS");
    await r.poll(62);
    const last = r.store.messagesOf(["lead"]).at(-1)?.text ?? "";
    expect(last).toContain("verdict: PASS");
    expect(last).not.toContain("verdict: FAIL");
    expect(last.match(/\(card /g)).toHaveLength(1);
  });
});

describe("subject through the chain", () => {
  test("an escalated ask keeps the Engineer's card, not one named in its text", async () => {
    const r = rig();
    r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:MOX-9",
      to: "tl:devd",
      text: "blocked by MOX-8",
    });
    await r.poll(31);
    r.state("In Progress");
    r.store.upsertTrackerCard({
      connection: "c1",
      linear_id: LinearId.parse("MOX-8"),
      title: "t",
      state_id: "s",
      state_name: "Done",
      url: "",
      refreshed_at: 1,
    });
    r.verdict("FAIL");
    await r.poll(62);
    expect(r.store.messagesOf(["lead"]).at(-1)?.text).toContain("card MOX-9, verdict: FAIL");
  });
});

describe("original ask text", () => {
  test("an original ask that ends like a status keeps its text", async () => {
    const r = rig();
    const text = "why (card MOX-9, verdict: x, tree: y)";
    r.store.addMessage({ kind: "session-ask", type: "ask", from: "tl:devd", to: "tl:devd", text });
    await r.poll(31);
    expect(r.sent()[0]).toContain(`unanswered: ${text} (card MOX-9`);
  });
});

describe("landed is not done", () => {
  test("a landed card that is not Done keeps its ask live", async () => {
    const r = rig();
    r.ask();
    r.state("In Review");
    r.store.appendEvent("card.landed", { card: "MOX-9" });
    await r.poll(31);
    expect(r.sent()).toHaveLength(1);
    expect(r.store.eventsOfKind("ask.settled")).toEqual([]);
  });
});

describe("text of a further hop", () => {
  test("a further hop without a card keeps the sender's text whole", async () => {
    const r = rig();
    const text = "why (card MOX-1, verdict: x, tree: y) and MOX-2";
    r.store.addMessage({ kind: "session-ask", type: "ask", from: "tl:devd", to: "tl:devd", text });
    await r.poll(31);
    await r.poll(62);
    expect(r.store.messagesOf(["lead"]).at(-1)?.text).toEndWith(`unanswered: ${text}`);
  });
});

describe("a landing settles only an ask sent before it", () => {
  const land = (r: ReturnType<typeof rig>, c: string) =>
    r.store.recordLanding(CardId.parse("MOX-9"), SHA(c));
  const engineerAsk = (r: ReturnType<typeof rig>) =>
    r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:MOX-9",
      to: "tl:devd",
      text: "which order?",
    });
  const settled = (r: ReturnType<typeof rig>) =>
    r.store.eventsOfKind("ask.settled").map((e) => e.data.message);

  test("an ask after the landing stays open and escalates", async () => {
    const r = rig();
    land(r, "d");
    r.clock.advance(MIN);
    const id = engineerAsk(r);
    await r.poll(2);
    expect(r.store.getMessage(id)?.closed_at).toBeNull();
    expect(settled(r)).toEqual([]);
    await r.poll(33);
    expect(r.store.messagesOf(["em"]).filter((m) => m.escalated_from === id)).toHaveLength(1);
  });

  test("a landing after the ask settles it", async () => {
    const r = rig();
    const id = engineerAsk(r);
    r.clock.advance(MIN);
    land(r, "d");
    await r.poll(2);
    expect(settled(r)).toEqual([id]);
    expect(r.store.getMessage(id)?.close_reason).toBe("settled");
  });

  test("a second landing after the ask settles it", async () => {
    const r = rig();
    land(r, "d");
    r.clock.advance(MIN);
    const id = engineerAsk(r);
    r.clock.advance(MIN);
    land(r, "e");
    await r.poll(3);
    expect(settled(r)).toEqual([id]);
  });
});

describe("a tracker Done that devd did not accept leaves the ask open", () => {
  const USAGE = {
    input_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 0,
  };
  /** A landed card, Done in the tracker's cached row, with an Engineer ask sent after the landing. */
  const doneAfterLanding = (r: ReturnType<typeof rig>, landed = true) => {
    if (landed) r.store.recordLanding(CardId.parse("MOX-9"), SHA("d"));
    r.clock.advance(MIN);
    const id = r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:MOX-9",
      to: "tl:devd",
      text: "re-login, then rerun devd pmv",
    });
    r.state("Done");
    return id;
  };
  const override = (r: ReturnType<typeof rig>, actor: string) =>
    r.store.appendEvent("card.override", {
      card: "MOX-9",
      connection: "c1",
      landing: SHA("d"),
      action: "done",
      actor,
      reason: "r",
    });

  test("a landed card Done in the tracker with no verdict and no override keeps its ask open", async () => {
    const r = rig();
    const id = doneAfterLanding(r);
    await r.poll(2);
    expect(r.store.getMessage(id)?.closed_at).toBeNull();
    expect(r.store.eventsOfKind("ask.settled")).toEqual([]);
  });

  test("with no override and no PASS the ask stays open", async () => {
    const r = rig();
    const id = doneAfterLanding(r);
    await r.poll(2);
    expect(r.store.getMessage(id)?.closed_at).toBeNull();
  });

  test("an old override with actor tracker still stands and settles the ask", async () => {
    const r = rig();
    const id = doneAfterLanding(r);
    override(r, "tracker");
    await r.poll(2);
    expect(r.store.getMessage(id)?.close_reason).toBe("settled");
  });

  test("a PASS for the landing settles the ask", async () => {
    const r = rig();
    const id = doneAfterLanding(r);
    r.store.recordPmvVerdict(
      {
        card_id: CardId.parse("MOX-9"),
        commit_sha: SHA("d"),
        verdict: "PASS",
        criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
      },
      USAGE,
    );
    await r.poll(2);
    expect(r.store.getMessage(id)?.close_reason).toBe("settled");
  });

  test("a TL override for the landing settles the ask", async () => {
    const r = rig();
    const id = doneAfterLanding(r);
    override(r, "9e10c35e-67c1-4332-934d-3fed8fa75c8d");
    await r.poll(2);
    expect(r.store.getMessage(id)?.close_reason).toBe("settled");
  });

  test("a card with no landing that is Done settles the ask, as before", async () => {
    const r = rig();
    const id = doneAfterLanding(r, false);
    await r.poll(2);
    expect(r.store.getMessage(id)?.close_reason).toBe("settled");
  });
});
