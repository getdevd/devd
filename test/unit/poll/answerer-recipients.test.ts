import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ZodType } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { checkSessions } from "../../../src/cli/poll.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { liveSender } from "../../helpers/live-sender.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
const OPS_LINE =
  "- Ops may spend 1 USD more on a staging run. (decision d-00000001, added 2026-11-01, scope ops)";
const EM_LINE = "- Only the EM stops a machine. (decision d-00000002, added 2026-11-01, scope em)";
const SHARED = "- Use bun, not npm. (decision d-00000003, added 2026-11-01)";
const DECISIONS = `${[OPS_LINE, EM_LINE, SHARED].join("\n")}\n`;
const NOON = Date.UTC(2026, 9, 20, 12);

type Req = Parameters<SessionRunner["once"]>[0];
type Item = { id: number; action: string; quote: string; text: string };

const answerItem = (id: number, quote = SHARED): Item => ({
  id,
  action: "answer",
  quote,
  text: "Do it.",
});
const escalateItem = (id: number): Item => ({ id, action: "escalate", quote: "", text: "" });

function world(answerer: Record<string, unknown> = {}) {
  const root = tempDir();
  const home = join(root, ".devd");
  mkdirSync(home);
  const writeConfig = (a: Record<string, unknown>) =>
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        projects: { devd: { repo: "/r/o/d" } },
        answerer: { model: "claude-haiku-5-5", daily_cap: 100, ...a },
      }),
    );
  writeConfig(answerer);
  writeFileSync(join(home, "decisions.md"), DECISIONS);
  const clock = new FakeClock(NOON);
  const calls: Req[] = [];
  let script: (req: Req) => Item[] = () => [];
  const runner = new StubRunner();
  Object.defineProperty(runner, "once", {
    value: async (req: Req & { schema: ZodType }) => {
      calls.push(req);
      return ok({ value: req.schema.parse({ items: script(req) }), usage: USAGE });
    },
  });
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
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
  const poll = async () => {
    const cfg = loadConfig(join(home, "config.json"));
    expect(cfg.ok).toBe(true);
    if (!cfg.ok) return;
    await checkSessions(deps(), cfg.value, async () => ok({ rows: [], warnings: [] }));
  };
  const ask = (to: string, text = "can I spend 1 USD more?", from = "eng:A-1") => {
    liveSender(store, from);
    return store.addMessage({ kind: "session-ask", type: "ask", from, to, text });
  };
  const replies = (to: string, from: string) =>
    store.messagesOf([to]).filter((m) => m.from_addr === from);
  const ids = (req: Req | undefined) =>
    [...(req?.prompt.matchAll(/-----BEGIN ASK (\d+)-----/g) ?? [])].map((m) => Number(m[1]));
  const callRows = () => {
    const db = new Database(join(home, "devd.db"), { readonly: true });
    try {
      return db.query("SELECT day, calls FROM answerer_calls").all();
    } finally {
      db.close();
    }
  };
  return {
    callRows,
    root,
    home,
    clock,
    calls,
    store,
    poll,
    ask,
    replies,
    ids,
    writeConfig,
    script: (f: (req: Req) => Item[]) => {
      script = f;
    },
  };
}

const ALL = { recipients: ["em", "tl", "ops"] };

describe("answerer recipients", () => {
  test("C1: ops is answered when listed, left alone when unset", async () => {
    const w = world(ALL);
    const a = w.ask("ops");
    w.script((req) => w.ids(req).map((id) => answerItem(id)));
    expect(w.callRows()).toEqual([]);
    await w.poll();
    expect(w.calls).toHaveLength(1);
    expect(w.callRows()).toEqual([{ day: "2026-10-20", calls: 1 }]);
    const batches = w.store.eventsOfKind("answerer.batch");
    expect(batches.map((e) => e.data)).toEqual([{ recipient: "ops", ask_ids: [a] }]);
    const [r] = w.replies("eng:A-1", "auto:ops");
    expect(r?.reply_to).toBe(a);
    expect(r?.text).toContain(`Decision: ${SHARED}`);
    expect(r?.text).toContain("devd ask ops");
    expect(w.store.eventsOfKind("answerer.reply").map((e) => e.data)).toEqual([
      { ask_id: a, recipient: "ops", quote: SHARED },
    ]);

    const off = world();
    off.ask("ops");
    off.script((req) => off.ids(req).map((id) => answerItem(id)));
    await off.poll();
    expect(off.calls).toHaveLength(0);
    expect(off.callRows()).toEqual([]);
    expect(off.store.eventsOfKind("answerer.batch")).toHaveLength(0);
  });

  test("C1: the store takes ops and refuses owner and lead", () => {
    const w = world();
    const a = w.ask("ops");
    let got: number[] | string = "";
    try {
      got = w.store.answerableAsks("ops", 10);
    } catch (e) {
      got = e instanceof Error ? e.message : String(e);
    }
    expect(got).toEqual([a]);
    expect(() => w.store.answerableAsks("owner", 10)).toThrow(RangeError);
    expect(() => w.store.answerableAsks("lead", 10)).toThrow(RangeError);
  });

  test("C2: each recipient sees its own scope", async () => {
    const w = world(ALL);
    w.ask("ops");
    w.ask("em");
    w.ask("tl:devd");
    w.script((req) => w.ids(req).map(escalateItem));
    await w.poll();
    await w.poll();
    await w.poll();
    const [ops, em, tl] = w.calls.map((c) => c.prompt);
    expect(ops).toContain("Ops may spend");
    expect(ops).not.toContain("Only the EM stops");
    expect(em).toContain("Only the EM stops");
    expect(em).not.toContain("Ops may spend");
    expect(tl).not.toContain("Ops may spend");
    expect(tl).not.toContain("Only the EM stops");
  });

  test("C3: the oldest ask goes first, the cap is shared, the list limits", async () => {
    const w = world({ ...ALL, daily_cap: 2 });
    const o = w.ask("ops");
    const t = w.ask("tl:devd");
    const e = w.ask("em");
    w.script((req) => w.ids(req).map(escalateItem));
    await w.poll();
    await w.poll();
    await w.poll();
    expect(w.calls.map((c) => w.ids(c))).toEqual([[o], [t]]);
    w.clock.advance(24 * 60 * 60 * 1000);
    await w.poll();
    expect(w.calls.map((c) => w.ids(c))).toEqual([[o], [t], [e]]);

    const only = world({ recipients: ["ops"] });
    only.ask("em");
    only.ask("tl:devd");
    const op = only.ask("ops");
    only.script((req) => only.ids(req).map(escalateItem));
    await only.poll();
    await only.poll();
    expect(only.calls.map((c) => only.ids(c))).toEqual([[op]]);
  });

  test("C4: refusals", async () => {
    const w = world(ALL);
    const good = w.ask("ops");
    const acked = w.ask("ops");
    expect(w.store.ackMessages([acked], ["ops"]).ok).toBe(true);
    w.ask("ops", "x".repeat(4001));
    w.script((req) => w.ids(req).map((id) => answerItem(id, "not in the decisions")));
    await w.poll();
    expect(w.ids(w.calls[0])).toEqual([good]);
    expect(w.calls[0]?.prompt).toContain("that no decision grants is escalated");
    expect(w.replies("eng:A-1", "auto:ops")).toHaveLength(0);
    expect(w.store.getMessage(good)?.acked_at).toBeNull();
    expect(() => w.store.storeAutoReply(good, "owner", "a", "b")).toThrow(RangeError);
    expect(() => w.store.storeAutoReply(good, "lead", "a", "b")).toThrow(RangeError);

    for (const bad of [["ops", "owner"], ""]) {
      w.writeConfig({ recipients: bad });
      expect(loadConfig(join(w.home, "config.json")).ok).toBe(false);
    }
  });

  test("an empty list claims no ask", async () => {
    const w = world({ recipients: [] });
    w.ask("ops");
    w.ask("em");
    w.script((req) => w.ids(req).map(escalateItem));
    await w.poll();
    expect(w.calls).toHaveLength(0);
  });

  test("C4: an escalation stores nothing", async () => {
    const w = world(ALL);
    const a = w.ask("ops");
    w.script((req) => w.ids(req).map(escalateItem));
    await w.poll();
    expect(w.ids(w.calls[0])).toEqual([a]);
    expect(w.replies("eng:A-1", "auto:ops")).toHaveLength(0);
    await w.poll();
    expect(w.calls).toHaveLength(1);
  });

  test("C5: a re-ask is never claimed", async () => {
    const w = world(ALL);
    const first = w.ask("ops");
    w.script((req) => w.ids(req).map((id) => answerItem(id)));
    await w.poll();
    const [r] = w.replies("eng:A-1", "auto:ops");
    if (r === undefined) throw new Error("no reply");
    liveSender(w.store, "eng:A-1");
    const re = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: "ops",
      text: "why not?",
      reply_to: r.id,
    });
    const fresh = w.ask("ops", "another one", "eng:A-2");
    await w.poll();
    expect(w.ids(w.calls[1])).toEqual([fresh]);
    expect(w.ids(w.calls[1])).not.toContain(re);
    expect(w.store.getMessage(re)).not.toBeNull();
    expect(w.replies("eng:A-1", "auto:ops")).toHaveLength(1);
    expect(w.store.getMessage(first)?.id).toBe(first);
  });
});
