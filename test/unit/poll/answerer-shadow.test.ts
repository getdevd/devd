import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ZodType, z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import * as pollModule from "../../../src/cli/poll.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { decide } from "../../../src/poll/answerer.ts";
import type { SessionError, SessionRunner } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { liveSender } from "../../helpers/live-sender.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const USAGE = {
  input_tokens: 7,
  cache_read_tokens: 5,
  cache_creation_tokens: 3,
  output_tokens: 11,
};
const DECISIONS = "# Decisions\nUse bun, not npm.\nSquash every branch.\n";
const NOON = Date.UTC(2026, 9, 20, 12);
const HOUR = 3_600_000;
const LINE = "card A-1, criterion 2: cannot check it; missing tool: a browser";

type Req = Parameters<SessionRunner["once"]>[0];
type Scripted = Result<unknown, SessionError> | "throw";
const GOOD = { action: "answer", option: "A", quote: "Use bun, not npm.", text: "Use bun." };

function recorder() {
  const calls: Req[] = [];
  const rec = { calls, script: (_r: Req): Scripted => ok(GOOD) };
  const runner = Object.assign(new StubRunner(), rec);
  Object.defineProperty(runner, "once", {
    value: async (req: Req & { schema: ZodType }) => {
      runner.calls.push(req);
      const s = runner.script(req);
      if (s === "throw") throw new Error("runner exploded");
      if (!s.ok) return s;
      return ok({ value: req.schema.parse(s.value), usage: USAGE });
    },
  });
  return runner;
}

function world(shadow: Record<string, unknown> | null = {}, start = NOON) {
  const root = tempDir();
  const home = join(root, ".devd");
  mkdirSync(home);
  writeFileSync(join(home, "decisions.md"), DECISIONS);
  const config: Record<string, unknown> = {
    claude_model: "claude-opus-5-5",
    connections: {
      lin: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "KEY_LIN",
        states: {
          ready: "Ready",
          in_progress: "In Progress",
          in_review: "In Review",
          done: "Done",
        },
      },
    },
    projects: { devd: { repo: "/r/o/d", connection: "lin" }, other: { repo: "/r/o/o" } },
  };
  if (shadow !== null) config.answerer_shadow = { model: "sonnet", projects: ["devd"], ...shadow };
  writeFileSync(join(home, "config.json"), JSON.stringify(config));
  const clock = new FakeClock(start);
  const runner = recorder();
  const open = () => {
    const s = Store.open(join(home, "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };
  const store = open();
  const cwd = join(root, "cwd");
  mkdirSync(cwd);
  const deps = (): CliDeps => ({
    clock,
    env: { HOME: root },
    cwd,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: () => {
      throw new Error("no verify");
    },
    runner: () => runner,
    codeHost: () => {
      throw new Error("no code host");
    },
    git: gitRunner,
    readStdin: async () => "",
  });
  let refreshes = 0;
  async function pass() {
    const cfg = loadConfig(join(home, "config.json"));
    if (!cfg.ok) throw new Error("config");
    await pollModule.checkSessions(deps(), cfg.value, async () => {
      refreshes++;
      return ok({ rows: [], warnings: [] });
    });
  }
  const ask = (to: string, text = LINE, from = "eng:A-1") => {
    liveSender(store, from);
    return store.addMessage({ kind: "session-ask", type: "ask", from, to, text });
  };
  const saveCard = (connection = "lin", card = "A-1") =>
    store.saveCardText({
      card_id: LinearId.parse(card),
      connection,
      title: "Card title X",
      description: "Card description Y",
      saved_at: 1,
    });
  const sql = (q: string) => {
    const db = new Database(join(home, "devd.db"), { readonly: true });
    try {
      return db.query(q).all();
    } finally {
      db.close();
    }
  };
  return {
    home,
    store,
    open,
    clock,
    runner,
    pass,
    ask,
    saveCard,
    sql,
    refreshes: () => refreshes,
    shadowEvents: () => store.eventsOfKind("answerer.shadow"),
    claims: () => store.eventsOfKind("answerer.shadow.claim"),
  };
}

describe("shadow on", () => {
  test("one pass makes one call without tools and records only events", async () => {
    const w = world();
    w.saveCard();
    const id = w.ask("tl:devd");
    w.clock.advance(HOUR);
    const askRow = w.sql(`SELECT * FROM messages WHERE id = ${id}`);
    const messages = w.sql("SELECT * FROM messages");
    await w.pass();
    expect(w.runner.calls).toHaveLength(1);
    const req = w.runner.calls[0];
    expect(req?.noTools).toBe(true);
    for (const part of ["Card title X", "Card description Y", "criterion: 2", "missing: tool"])
      expect(req?.prompt).toContain(part);
    expect(w.claims()).toHaveLength(1);
    const events = w.shadowEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toMatchObject({
      ask_id: id,
      recipient: "tl:devd",
      card: "A-1",
      model: "sonnet",
      action: "answer",
      option: "",
      quote: "Use bun, not npm.",
      text: "Use bun.",
      valid: true,
      input_tokens: 7,
      cache_read_tokens: 5,
      cache_creation_tokens: 3,
      output_tokens: 11,
      ms: 0,
    });
    const sha = events[0]?.data;
    expect(sha).toMatchObject({ prompt_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(w.sql("SELECT * FROM messages")).toEqual(messages);
    expect(w.sql(`SELECT * FROM messages WHERE id = ${id}`)).toEqual(askRow);
    expect(w.store.eventsOfKind("answerer.batch")).toHaveLength(0);
    expect(w.store.eventsOfKind("answerer.reply")).toHaveLength(0);
    expect(w.sql("SELECT * FROM answerer_calls")).toEqual([]);
    await w.pass();
    expect(w.runner.calls).toHaveLength(1);
    expect(w.refreshes()).toBe(2);
  });

  test("an invalid answer is recorded as not valid", async () => {
    const w = world();
    w.ask("tl:devd");
    w.runner.script = () => ok({ ...GOOD, quote: "not in the decisions" });
    await w.pass();
    expect(w.shadowEvents()[0]?.data).toMatchObject({
      valid: false,
      action: "escalate",
    });
  });

  test("decide counts an invalid answer as an escalation", async () => {
    const runner = recorder();
    runner.script = () => ok({ ...GOOD, quote: "not in the decisions" });
    const out = await decide(
      { runner, clock: new FakeClock(NOON), cwd: ".", model: "m" },
      { decisions: DECISIONS, cardText: "t", facts: [], ask: "a" },
    );
    expect(out.outcome === "done" && out.valid === false && out.answer.action === "escalate").toBe(
      true,
    );
  });
});

describe("not shadowed", () => {
  test("no key, other project, other text, closed, reply, old: no call and no event", async () => {
    const off = world(null);
    off.ask("tl:devd");
    await off.pass();
    expect(off.runner.calls).toHaveLength(0);

    const w = world();
    w.ask("tl:other");
    w.ask("tl:devd", "card A-1, criterion 2: cannot check it, missing tool");
    const closed = w.ask("tl:devd");
    w.sql("SELECT 1");
    const db = new Database(join(w.home, "devd.db"));
    db.run(`UPDATE messages SET closed_at = 1 WHERE id = ${closed}`);
    const parent = w.ask("tl:devd", "something else");
    w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: "tl:devd",
      text: LINE,
      reply_to: parent,
    });
    const old = w.ask("tl:devd");
    db.run(`UPDATE messages SET created_at = ${NOON - 25 * HOUR} WHERE id = ${old}`);
    db.close();
    await w.pass();
    expect(w.runner.calls).toHaveLength(0);
    expect(w.shadowEvents()).toHaveLength(0);
    expect(w.claims()).toHaveLength(0);
    expect(w.refreshes()).toBe(1);
  });

  test("a sender that is no session gives role unknown", async () => {
    const w = world();
    w.ask("tl:devd", LINE, "someone");
    await w.pass();
    expect(w.runner.calls[0]?.prompt).toContain("asker role: unknown");
  });
});

describe("facts", () => {
  const review = (w: ReturnType<typeof world>) =>
    w.store.recordReviewVerdict({
      card_id: "A-1",
      base_commit: "b".repeat(40),
      head_tree: "c".repeat(40),
      round: 1,
      verdict: "FAIL",
      findings: "[]",
    });

  test("a landing and a FAIL verdict are named", async () => {
    const w = world();
    w.store.insertSession({
      session_id: "sess-1",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "devd",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 0,
    });
    w.saveCard();
    w.store.recordLanding(CardId.parse("A-1"), "a".repeat(40));
    review(w);
    w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "sess-1",
      to: "tl:devd",
      text: LINE,
    });
    await w.pass();
    const prompt = w.runner.calls[0]?.prompt ?? "";
    expect(prompt).toContain("landed: yes");
    expect(prompt).toContain("review verdict: FAIL");
    expect(prompt).toContain("asker role: engineer");
  });

  test("a card text of another connection is not used", async () => {
    const w = world();
    w.saveCard("elsewhere");
    w.store.recordLanding(CardId.parse("A-1"), "a".repeat(40));
    review(w);
    w.ask("tl:devd");
    await w.pass();
    const prompt = w.runner.calls[0]?.prompt ?? "";
    expect(prompt).toContain("no card text stored");
    expect(prompt).not.toContain("Card title X");
    expect(prompt).toContain("landed: unknown");
    expect(prompt).toContain("review verdict: unknown");
  });

  test("a card text under two connections gives unknown facts", async () => {
    const w = world();
    w.saveCard("lin");
    w.saveCard("elsewhere");
    w.store.recordLanding(CardId.parse("A-1"), "a".repeat(40));
    w.ask("tl:devd");
    await w.pass();
    const prompt = w.runner.calls[0]?.prompt ?? "";
    expect(prompt).toContain("Card title X");
    expect(prompt).toContain("landed: unknown");
  });
});

describe("cap, claims and failures", () => {
  test("the daily cap counts per UTC day", async () => {
    const day = Date.UTC(2026, 9, 20);
    const w = world({ daily_cap: 1 }, day + 23.5 * HOUR);
    const first = w.ask("tl:devd");
    w.clock.advance(10 * 60_000);
    const second = w.ask("tl:devd");
    w.clock.advance(10 * 60_000);
    await w.pass();
    await w.pass();
    expect(w.runner.calls).toHaveLength(1);
    expect(
      w.shadowEvents().map((e) => z.object({ ask_id: z.number() }).parse(e.data).ask_id),
    ).toEqual([first]);
    w.clock.advance(20 * 60_000);
    await w.pass();
    expect(
      w.shadowEvents().map((e) => z.object({ ask_id: z.number() }).parse(e.data).ask_id),
    ).toEqual([first, second]);
  });

  test("two handles on one file claim an ask once", () => {
    const w = world();
    const id = w.ask("tl:devd");
    const other = w.open();
    const now = w.clock.now();
    const a = w.store.claimShadowAsk(id, ["devd"], now, 50);
    const b = other.claimShadowAsk(id, ["devd"], now, 50);
    expect([a === null, b === null].sort()).toEqual([false, true]);
    expect(w.claims()).toHaveLength(1);
  });

  test("two handles claiming two asks stay within the cap", () => {
    const w = world();
    const one = w.ask("tl:devd");
    const two = w.ask("tl:devd");
    const other = w.open();
    const now = w.clock.now();
    w.store.claimShadowAsk(one, ["devd"], now, 1);
    other.claimShadowAsk(two, ["devd"], now, 1);
    expect(w.claims()).toHaveLength(1);
  });

  test("an ask closed before the claim is not claimed", () => {
    const w = world();
    const id = w.ask("tl:devd");
    const db = new Database(join(w.home, "devd.db"));
    db.run(`UPDATE messages SET closed_at = 1 WHERE id = ${id}`);
    db.close();
    expect(w.store.claimShadowAsk(id, ["devd"], w.clock.now(), 50)).toBeNull();
    expect(w.claims()).toHaveLength(0);
  });

  test("a failed call records the error kind only and is not tried again", async () => {
    const w = world();
    w.ask("tl:devd");
    w.runner.script = () => err({ kind: "once-failed", detail: "secret detail text" });
    await w.pass();
    await w.pass();
    expect(w.runner.calls).toHaveLength(1);
    expect(w.shadowEvents()[0]?.data).toEqual({
      ask_id: expect.any(Number),
      recipient: "tl:devd",
      card: "A-1",
      error: "once-failed",
    });
    expect(w.refreshes()).toBe(2);
  });

  test("a thrown call does not stop the refresh", async () => {
    const w = world();
    w.ask("tl:devd");
    w.runner.script = () => "throw";
    await w.pass();
    expect(w.refreshes()).toBe(1);
    expect(w.shadowEvents()[0]?.data).toMatchObject({ error: "once-failed" });
    expect(w.shadowEvents()[0]?.data).not.toHaveProperty("detail");
  });

  test("an ask with a secret-like string makes no call", async () => {
    const w = world();
    w.ask("tl:devd", `${LINE}: API_KEY=abcdef`);
    await w.pass();
    expect(w.runner.calls).toHaveLength(0);
    expect(w.shadowEvents()[0]?.data).toMatchObject({ error: "secret-like-input" });
  });

  test("a secret-like answer is withheld and an option is dropped", async () => {
    const w = world();
    w.ask("tl:devd");
    w.runner.script = () => ok({ ...GOOD, text: "set API_KEY=abcdef", option: "A" });
    await w.pass();
    expect(w.shadowEvents()[0]?.data).toMatchObject({
      text: "[withheld: secret-like text]",
      option: "",
    });
  });
});

describe("with the live answerer", () => {
  test("one ask is answered live and shadowed once", async () => {
    const w = world();
    const cfgPath = join(w.home, "config.json");
    const cfg = JSON.parse(await Bun.file(cfgPath).text());
    cfg.answerer = { model: "claude-haiku-5-5", daily_cap: 10 };
    writeFileSync(cfgPath, JSON.stringify(cfg));
    const id = w.ask("tl:devd");
    w.runner.script = (req) =>
      req.noTools === true
        ? ok(GOOD)
        : ok({ items: [{ id, action: "answer", quote: "Use bun, not npm.", text: "Use bun." }] });
    await w.pass();
    const batches = w.store.eventsOfKind("answerer.batch");
    expect(batches).toHaveLength(1);
    expect(batches[0]?.data).toMatchObject({ ask_ids: [id] });
    const replies = w.store.messagesOf(["eng:A-1"]).filter((m) => m.from_addr.startsWith("auto:"));
    expect(replies).toHaveLength(1);
    expect(replies[0]?.reply_to).toBe(id);
    expect(w.claims()).toHaveLength(1);
    expect(w.shadowEvents()[0]?.data).toMatchObject({ ask_id: id });
  });
});

describe("config", () => {
  test("a config without the key parses; an empty projects list is refused", () => {
    const w = world(null);
    expect(loadConfig(join(w.home, "config.json")).ok).toBe(true);
    const bad = world({ projects: [] });
    expect(loadConfig(join(bad.home, "config.json")).ok).toBe(false);
  });

  test("the cap defaults to 50", () => {
    const w = world();
    const c = loadConfig(join(w.home, "config.json"));
    expect(c.ok && c.value.answerer_shadow?.daily_cap).toBe(50);
  });
});
