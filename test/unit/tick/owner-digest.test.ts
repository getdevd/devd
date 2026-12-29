import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { answerNeedsFromOwnerText, openMissingNeedBlockers } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { buildSpend } from "../../../src/metrics/spend.ts";
import { buildOwnerDigest, requestEmDigest } from "../../../src/tick/em-digest.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DAY = Date.UTC(2026, 11, 8);
const at = (h: number, m = 0) => DAY + (h * 60 + m) * 60_000;
const CONFIG: Config = {
  em: { quiet_start: "10:00", quiet_end: "10:00" },
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "t",
      api_key_env: "KEY",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
};

function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  const clock = new FakeClock(at(0));
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const env = { HOME: home };
  let n = 0;
  const card = (id: string, state: string, title = `title of ${id}`) =>
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse(id),
      title,
      state_id: state,
      state_name: state,
      url: "u",
      refreshed_at: 1,
    });
  const engineer = (cardId: string) => {
    const id = `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
    store.insertSession({
      session_id: id,
      name: `eng:${cardId}`,
      role: "engineer",
      card_id: cardId,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: at(1) + n,
    });
    return id;
  };
  const em = () =>
    store.insertSession({
      session_id: "em1",
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "local",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: at(0),
    });
  const need = (cardId: string, extra: Record<string, unknown> = {}) => {
    const id = store.appendEvent("owner_need.added", {
      card: cardId,
      what: "accept or redo the test post",
      env: null,
      machine: "hq",
      project: null,
      by: "ops",
      reply: ["accept", "redo"],
      ...extra,
    });
    openMissingNeedBlockers(store);
    return id;
  };
  const digest = (now: number, write = false) =>
    buildOwnerDigest(store, CONFIG, env, now, { write });
  const lines = (now: number) => digest(now).lines;
  const events = (kind: string) => store.eventsOfKind(kind);
  return { home, clock, store, env, card, engineer, em, need, digest, lines, events };
}

const line = (lines: readonly string[], label: string) =>
  lines.find((l) => l.startsWith(label)) ?? "";

describe("answerNeedsFromOwnerText", () => {
  test("an answer with a reply word meets the need; a mention does not", () => {
    const w = world();
    w.need("FRX-2050");
    w.clock.advance(at(17, 35) - w.clock.now());
    answerNeedsFromOwnerText(w.store, "what is FRX-2050 doing?", { requireReplyWord: true });
    expect(w.events("owner_need.met")).toHaveLength(0);
    expect(line(w.lines(at(19, 40)), "You:")).toContain("FRX-2050");
    answerNeedsFromOwnerText(w.store, "FRX-2050 accept, ship it", { requireReplyWord: true });
    expect(w.events("owner_need.met")).toHaveLength(1);
    expect(line(w.lines(at(19, 40)), "You:")).toBe("You: nothing.");
  });

  test("a reply word without the card id meets nothing; a need with no stored words uses the fixed list", () => {
    const w = world();
    w.need("FRX-2050", { reply: [] });
    answerNeedsFromOwnerText(w.store, "accept", { requireReplyWord: true });
    answerNeedsFromOwnerText(w.store, "FRX-20500 accept", { requireReplyWord: true });
    expect(w.events("owner_need.met")).toHaveLength(0);
    answerNeedsFromOwnerText(w.store, "FRX-2050 Approve", { requireReplyWord: true });
    expect(w.events("owner_need.met")).toHaveLength(1);
  });

  test("a card id alone meets the need on the push channel rule", () => {
    const w = world();
    w.need("FRX-2050");
    answerNeedsFromOwnerText(w.store, "FRX-2050");
    expect(w.events("owner_need.met")).toHaveLength(1);
  });

  test("two unmet needs of a card meet nothing, also with distinct reply words, and the owner gets the list", () => {
    const w = world();
    w.need("FRX-2050");
    w.need("FRX-2050", { reply: ["grant"] });
    answerNeedsFromOwnerText(w.store, "FRX-2050 grant", { requireReplyWord: true });
    answerNeedsFromOwnerText(w.store, "FRX-2050");
    expect(w.events("owner_need.met")).toHaveLength(0);
    const told = w.store.messagesOf(["em"]).filter((m) => m.text.includes("2 unmet needs"));
    expect(told).toHaveLength(2);
  });

  test("an answer on a card with two unmet needs still closes its open owner ask", () => {
    const w = world();
    w.need("FRX-2050");
    w.need("FRX-2050");
    w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "owner",
      text: "ship FRX-2050?",
      card_id: "FRX-2050",
    });
    answerNeedsFromOwnerText(w.store, "FRX-2050 accept", { requireReplyWord: true });
    expect(w.events("owner_need.met")).toHaveLength(0);
    expect(w.store.openOwnerMessages().filter((m) => m.type === "ask")).toEqual([]);
  });

  test("a mention of a card with two unmet needs and no reply word sends nothing", () => {
    const w = world();
    w.need("FRX-2050");
    w.need("FRX-2050");
    answerNeedsFromOwnerText(w.store, "what is FRX-2050 doing?", { requireReplyWord: true });
    expect(w.store.messagesOf(["em"])).toHaveLength(0);
  });

  test("an answer closes an open owner ask of the card and tells its sender", () => {
    const w = world();
    w.need("FRX-2050");
    const ask = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "owner",
      text: "ship FRX-2050?",
      card_id: "FRX-2050",
    });
    answerNeedsFromOwnerText(w.store, "what is FRX-2050 doing?", { requireReplyWord: true });
    expect(w.store.openOwnerMessages().map((m) => m.id)).toEqual([ask]);
    answerNeedsFromOwnerText(w.store, "FRX-2050 accept", { requireReplyWord: true });
    expect(w.store.openOwnerMessages()).toEqual([]);
    const told = w.store.messagesOf(["em"]).filter((m) => m.from_addr === "owner");
    expect(told.map((m) => m.text)).toEqual(["FRX-2050 accept"]);
  });
});

describe("buildOwnerDigest", () => {
  test("Moved and You: each card sits in its section with its title, in at most 5 lines", () => {
    const w = world();
    w.card("FRX-3001", "In Review", "review one");
    w.card("FRX-3002", "Done", "landed one");
    w.card("FRX-3003", "In Progress", "working one");
    w.card("FRX-3006", "In Progress", "need one");
    w.card("FRX-3007", "In Progress", "override one");
    w.engineer("FRX-3003");
    w.need("FRX-3006");
    w.clock.advance(at(8) - w.clock.now());
    w.store.appendEvent("card.landed", { card: "FRX-3002" });
    w.store.appendEvent("card.override", { card: "FRX-3007", reason: "shipped elsewhere" });
    const d = w.digest(at(19));
    const [header, moved, stuck, you, spend, ...rest] = d.text.split("\n");
    expect(rest).toEqual([]);
    expect(header).toBe("ACTION: Digest 19:00 UTC — 1 needs you.");
    expect(spend).toStartWith("Spend today:");
    expect(stuck).toBe("Stuck: nothing.");
    expect(moved).toBe(
      "Moved: 1 landed (landed one (FRX-3002)); review one (FRX-3001) in review; " +
        "working one (FRX-3003) in progress; override on override one (FRX-3007): shipped elsewhere.",
    );
    expect(you).toBe(
      "You: accept or redo the test post for need one (FRX-3006); reply accept or redo.",
    );
    expect(d.text).not.toContain("+");
  });

  test("Stuck: stopped, unverified, not-ready and gap items sit under who they wait on", () => {
    const w = world();
    w.card("FRX-3004", "In Progress", "stopped one");
    w.card("FRX-3005", "In Progress", "unverified one");
    w.store.recordSessionExit(w.engineer("FRX-3004"), "stop", "owner", {
      actor: "em",
      reason: "waits on a fix",
    });
    w.store.addNeed("repo", "probe", "true", "true");
    w.store.setNeedStatus("repo", "probe", "missing");
    const gap = w.store.saveGap({
      project: "",
      cause_kind: "credential",
      resource: "key",
      state: "approved",
      cards: ["A-1"],
      count_at_report: 1,
      waiting_at: null,
      landed_at: null,
    });
    w.store.addGapChange(gap, "answer", "owner", { answer: "approve", reason: "" });
    w.clock.advance(at(26) - w.clock.now());
    const landing = w.store.appendEvent("card.landed", { card: "FRX-3005", connection: "c" });
    w.store.appendEvent("tick.flag", { key: `landed-no-verifier:${landing}`, card: "FRX-3005" });
    const [, , stuck, , , ...rest] = w.digest(at(27)).text.split("\n");
    expect(rest).toEqual([]);
    expect(stuck).toContain("stopped one (FRX-3004): waits on a fix (waits on engineer)");
    expect(stuck).toContain("unverified one (FRX-3005): landed with no live verifier");
    expect(stuck).toContain("need not ready: repo/probe missing");
    expect(stuck).toContain("Gap 1 (credential key)");
    expect(stuck).toEndWith("(waits on EM).");
  });

  test("a need that is not ready is on Stuck, waiting on the EM", () => {
    const w = world();
    w.store.addNeed("r", "n", "true", "true");
    w.store.setNeedStatus("r", "n", "missing");
    expect(line(w.lines(at(10)), "Stuck:")).toBe(
      "Stuck: need not ready: r/n missing (waits on EM).",
    );
  });

  test("You is exactly 'You: nothing.' with no need, and names the act with one", () => {
    const w = world();
    expect(line(w.lines(at(10)), "You:")).toBe("You: nothing.");
    w.card("FRX-2049", "In Progress", "the post");
    w.engineer("FRX-2049");
    w.need("FRX-2049");
    const lines = w.lines(at(10));
    expect(line(lines, "You:")).toBe(
      "You: accept or redo the test post for the post (FRX-2049); reply accept or redo.",
    );
    expect(line(lines, "Moved:")).toBe("Moved: nothing.");
  });

  test("a Done card is on neither Moved nor Stuck, even with a staging wait or a live row", () => {
    const w = world();
    w.card("FRX-2048", "Done");
    w.card("FRX-2051", "Done");
    w.card("FRX-2052", "In Progress", "the real one");
    w.store.setWait(w.engineer("FRX-2048"), "staging deploy", 30);
    w.engineer("FRX-2051");
    w.engineer("FRX-2052");
    const lines = w.lines(at(19, 40));
    expect(line(lines, "Moved:")).toBe("Moved: the real one (FRX-2052) in progress.");
    expect(line(lines, "Stuck:")).toBe("Stuck: nothing.");
    expect(lines.join("\n")).not.toContain("FRX-2048");
    expect(lines.join("\n")).not.toContain("FRX-2051");
  });

  test("Stuck shows the stored reason; a done session is not stuck; unreachable is named", () => {
    const w = world();
    for (const c of ["FRX-2049", "FRX-2054", "FRX-2055"]) w.card(c, "In Progress");
    const a = w.engineer("FRX-2049");
    w.store.recordSessionExit(a, "stop", "owner", {
      actor: "em",
      reason: "waiting on fix round 2",
    });
    w.store.recordSessionExit(w.engineer("FRX-2054"), "done");
    w.store.markSessionUnreachable(w.engineer("FRX-2055"), {
      error: "no pane",
      power_state: null,
      last_activity_at: null,
      liveness: null,
    });
    const stuck = line(w.lines(at(19, 40)), "Stuck:");
    expect(stuck).toContain("FRX-2049");
    expect(stuck).toContain("waiting on fix round 2");
    expect(stuck).not.toContain("FRX-2054");
    expect(stuck).toContain("FRX-2055");
  });

  test("Moved lists landed ones after the last digest only", () => {
    const w = world();
    w.card("FRX-2047", "Done", "first");
    w.card("FRX-2053", "Done", "second");
    w.clock.advance(at(11) - w.clock.now());
    w.store.appendEvent("card.landed", { card: "FRX-2047" });
    expect(line(w.lines(at(19)), "Moved:")).toBe("Moved: 1 landed (first (FRX-2047)).");
    w.clock.advance(at(12) - w.clock.now());
    w.store.appendEvent("digest.sent", { lines: [] });
    w.clock.advance(at(18) - w.clock.now());
    w.store.appendEvent("card.landed", { card: "FRX-2053" });
    expect(line(w.lines(at(19)), "Moved:")).toBe("Moved: 1 landed (second (FRX-2053)).");
  });

  test("a long list of landed cards loses names from the end when it does not fit", () => {
    const w = world();
    w.clock.advance(at(11) - w.clock.now());
    for (const c of ["FRX-2047", "FRX-2053", "FRX-2060", "FRX-2061"]) {
      w.card(c, "Done");
      w.store.appendEvent("card.landed", { card: c });
    }
    expect(line(w.lines(at(19)), "Moved:")).toContain("4 landed (title of FRX-2047 (FRX-2047), ");
    const w2 = world();
    w2.clock.advance(at(11) - w2.clock.now());
    for (let i = 0; i < 12; i++) {
      w2.card(`FRX-${3100 + i}`, "Done");
      w2.store.appendEvent("card.landed", { card: `FRX-${3100 + i}` });
    }
    const moved = line(w2.lines(at(19)), "Moved:");
    expect(moved.length).toBeLessThanOrEqual(300);
    expect(moved).toMatch(
      /^Moved: 12 landed \(title of FRX-3100 \(FRX-3100\), .*, and \d+ more\)\.$/,
    );
  });

  test("a single long title is cut to 60 characters", () => {
    const w = world();
    w.card("FRX-3200", "In Review", "a very long title ".repeat(30));
    expect(line(w.lines(at(10)), "Moved:")).toBe(
      `Moved: ${"a very long title ".repeat(30).trim().slice(0, 59)}… (FRX-3200) in review.`,
    );
  });

  test("a request whose text names a longer id still shows its own card", () => {
    const w = world();
    w.card("FRX-3301", "Todo", "target");
    w.card("FRX-33010", "Todo", "other");
    w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "owner",
      text: "see FRX-33010",
      card_id: "FRX-3301",
    });
    expect(line(w.lines(at(10)), "You:")).toBe("You: see other (FRX-33010) (target (FRX-3301)).");
  });

  test("a request names its cards with their titles, and a fourth is a count", () => {
    const w = world();
    w.card("FRX-3300", "Todo", "the post");
    for (const t of ["ask a", "ask b", "ask c", "see FRX-3300"])
      w.store.addMessage({ kind: "session-ask", type: "ask", from: "em", to: "owner", text: t });
    expect(line(w.lines(at(10)), "You:")).toBe("You: ask a, ask b, ask c, and 1 more.");
  });

  test("a card with no tracker row shows its id", () => {
    const w = world();
    w.engineer("FRX-2070");
    expect(line(w.lines(at(10)), "Moved:")).toBe("Moved: FRX-2070 in progress.");
  });

  test("the block has the header, three headed lines and the Spend line", () => {
    const w = world();
    const d = w.digest(at(19, 40));
    expect(d.text.split("\n").map((l) => l.split(":")[0])).toEqual([
      "FYI",
      "Moved",
      "Stuck",
      "You",
      "Spend today",
    ]);
    expect(d.header).toBe("Digest 19:40 UTC");
  });

  test("Moved lists overrides and waivers after the last digest", () => {
    const w = world();
    w.clock.advance(at(8) - w.clock.now());
    w.store.appendEvent("card.override", { card: "FRX-1", reason: "goal shipped elsewhere" });
    expect(line(w.lines(at(9)), "Moved:")).toBe(
      "Moved: override on FRX-1: goal shipped elsewhere.",
    );
    w.clock.advance(at(10) - w.clock.now());
    w.store.appendEvent("digest.sent", { lines: [] });
    expect(line(w.lines(at(11)), "Moved:")).toBe("Moved: nothing.");
  });

  test("devd digest reads only: a finished card's need is left off and nothing is written", () => {
    const w = world();
    w.card("FRX-2056", "Done");
    w.need("FRX-2056");
    const before = w.store.eventsOfKind("owner_need.closed").length;
    const a = w.digest(at(19), false);
    const b = w.digest(at(19), false);
    expect(a.text).toBe(b.text);
    expect(line(a.lines, "You:")).toBe("You: nothing.");
    expect(w.events("owner_need.closed")).toHaveLength(before);
    expect(w.events("digest.sent")).toHaveLength(0);
    expect(a.changed).toBe(true);
    w.em();
    w.clock.advance(at(19) - w.clock.now());
    requestEmDigest(w.store, CONFIG, at(19), w.env);
    expect(w.events("owner_need.closed")).toHaveLength(before + 1);
  });
});

/** The id of a stored digest message; fails by assertion when none was stored. */
function id(sent: number | null): number {
  expect(sent).not.toBeNull();
  return sent ?? -1;
}

describe("requestEmDigest sends the block", () => {
  test("the message holds the block; an unchanged digest sends nothing; a landing does", () => {
    const w = world();
    w.em();
    w.card("FRX-2053", "Done", "second");
    w.card("FRX-2057", "Done", "third");
    w.clock.advance(at(18) - w.clock.now());
    w.store.appendEvent("card.landed", { card: "FRX-2053" });
    const first = requestEmDigest(w.store, CONFIG, at(19, 40), w.env);
    expect(first).not.toBeNull();
    const text = w.store.getMessage(id(first))?.text ?? "";
    expect(text).toContain("send the block below");
    expect(text).toContain(
      "\nMoved: 1 landed (second (FRX-2053)).\nStuck: nothing.\nYou: nothing.\n",
    );
    expect(w.events("digest.sent")).toHaveLength(1);
    w.store.ackMessages([id(first)], ["em"]);
    // The landing is before the new window: the Landed line changes to nothing.
    const second = requestEmDigest(w.store, CONFIG, at(21), w.env);
    expect(second).not.toBeNull();
    expect(w.store.getMessage(id(second))?.text).toContain("Moved: nothing.");
    expect(w.events("digest.sent")).toHaveLength(2);
    w.store.ackMessages([id(second)], ["em"]);
    expect(requestEmDigest(w.store, CONFIG, at(23), w.env)).toBeNull();
    expect(w.events("digest.sent")).toHaveLength(2);
    w.clock.advance(at(23, 30) - w.clock.now());
    w.store.appendEvent("card.landed", { card: "FRX-2057" });
    const third = requestEmDigest(w.store, CONFIG, at(23, 59), w.env);
    expect(third).not.toBeNull();
    expect(w.store.getMessage(id(third))?.text).toContain("third (FRX-2057)");
    expect(w.events("digest.sent")).toHaveLength(3);
  });
});

describe("spend line", () => {
  const priceFile = (home: string, rows: object[]) =>
    writeFileSync(
      join(home, ".devd", "prices.json"),
      `{"rows":[\n${rows.map((r) => JSON.stringify(r)).join(",\n")}\n]}\n`,
    );
  const row = (model: string, input: number, output = 0, provider = "anthropic") => ({
    provider,
    model,
    effective_from: "2026-01-01",
    input,
    cache_write: 0,
    cache_read: 0,
    output,
    source: "test",
  });
  const turn = (
    w: ReturnType<typeof world>,
    card: string,
    model: string | null,
    tokens: number,
    tool = "claude",
  ) => {
    const id = w.engineer(card);
    w.store.recordSegmentMessages(id, [
      {
        id: `m${id}`,
        model,
        tool,
        cli_version: "1",
        at: at(12),
        usage: {
          input_tokens: tokens,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 0,
        },
      },
    ]);
  };

  test("an unpriced model is named with its provider, and the stored model shows in the report", () => {
    const w = world();
    priceFile(w.home, [row("model-a", 3)]);
    turn(w, "FRX-2090", "model-a", 1_000_000);
    turn(w, "FRX-2091", "model-b", 869_000_000);
    expect(line(w.lines(at(13)), "Spend today:")).toBe(
      "Spend today: 3.00 USD; no price for anthropic/model-b (869M tokens); no card landed (24 h)",
    );
    const lines = buildSpend(
      [{ session_id: "s", role: "engineer", card_id: "C-1", started_at: 0 }],
      [
        {
          session_id: "s",
          runtime: "claude",
          model: "model-b",
          at: 1,
          input: 5,
          cache_read: 0,
          cache_write: 0,
          output: 0,
        },
      ],
      { price: () => null, provider: () => "anthropic" },
      2,
      new Map(),
    );
    expect(lines.unpriced_by_model.get("anthropic/model-b")).toBe(5);
    expect(lines.lines[0]?.model).toBe("model-b");
  });

  test("a seeded model routed to vertex takes the anthropic row; another provider stays unpriced", () => {
    const w = world();
    const config: Config = { ...CONFIG, usage: { routes: { claude: "vertex", codex: "openai" } } };
    priceFile(w.home, [row("model-a", 4, 20)]);
    const id = w.engineer("FRX-2090");
    const turns: [string, string][] = [
      ["claude", "model-a"],
      ["codex", "model-c"],
    ];
    for (const [tool, model] of turns)
      w.store.recordSegmentMessages(id, [
        {
          id: `x-${tool}`,
          model,
          tool,
          cli_version: "1",
          at: at(12),
          usage: {
            input_tokens: 1_000_000,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            output_tokens: tool === "claude" ? 1_000_000 : 0,
          },
        },
      ]);
    const d = buildOwnerDigest(w.store, config, w.env, at(13), { write: false });
    expect(line(d.lines, "Spend today:")).toBe(
      "Spend today: 24.00 USD; no price for openai/model-c (1M tokens); no card landed (24 h)",
    );
  });
});

describe("the verdict line", () => {
  const first = (d: { text: string }) => d.text.split("\n")[0];
  const land = (w: ReturnType<typeof world>, card: string) =>
    w.store.appendEvent("card.landed", { card });
  const verdict = (w: ReturnType<typeof world>, card: string, v: "PASS" | "FAIL") =>
    w.store.appendEvent("pmv.verdict", { card, verdict: v });

  test("counts are exact and not capped; the sections keep their items", () => {
    const w = world();
    w.clock.advance(at(8) - w.clock.now());
    for (let i = 0; i < 28; i++) {
      const id = `FRX-${4000 + i}`;
      land(w, id);
      verdict(w, id, "PASS");
    }
    for (let i = 0; i < 14; i++) {
      const id = `FRX-${5000 + i}`;
      w.card(id, "In Progress");
      w.need(id);
    }
    for (let i = 0; i < 7; i++) {
      const id = `FRX-${6000 + i}`;
      w.card(id, "In Progress");
      w.store.insertSession({
        session_id: `00000000-0000-4000-8000-${String(900 + i).padStart(12, "0")}`,
        name: `eng:${id}`,
        role: "engineer",
        card_id: id,
        project: "p",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: "/w",
        status: "unreachable",
        started_at: at(1) + i,
      });
    }
    const d = w.digest(at(7, 22));
    expect(first(d)).toBe(
      "ACTION: Digest 07:22 UTC — 28 landed and verified, 14 need you, 7 stuck.",
    );
    expect(d.text.split("\n")).toHaveLength(5);
  });

  test("the other tags", () => {
    const w = world();
    expect(first(w.digest(at(7, 22)))).toBe("FYI: Digest 07:22 UTC — nothing needs you.");
    w.clock.advance(at(8) - w.clock.now());
    land(w, "FRX-1");
    verdict(w, "FRX-1", "PASS");
    expect(first(w.digest(at(9)))).toBe("SHIPPED: Digest 09:00 UTC — 1 landed and verified.");
    w.card("FRX-2", "In Progress");
    w.store.insertSession({
      session_id: "00000000-0000-4000-8000-000000000999",
      name: "eng:FRX-2",
      role: "engineer",
      card_id: "FRX-2",
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "unreachable",
      started_at: at(1),
    });
    expect(first(w.digest(at(9)))).toBe(
      "BLOCKED: Digest 09:00 UTC — 1 landed and verified, 1 stuck.",
    );
  });

  test("a verdict counts only when the latest is PASS and after the newest landing", () => {
    const w = world();
    w.clock.advance(at(8) - w.clock.now());
    land(w, "FRX-1");
    verdict(w, "FRX-1", "PASS");
    verdict(w, "FRX-1", "FAIL");
    land(w, "FRX-2");
    verdict(w, "FRX-2", "PASS");
    land(w, "FRX-2");
    land(w, "FRX-3");
    land(w, "FRX-3");
    verdict(w, "FRX-3", "PASS");
    expect(first(w.digest(at(9)))).toBe("SHIPPED: Digest 09:00 UTC — 1 landed and verified.");
  });
});
