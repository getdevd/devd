import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import * as messages from "../../../src/cli/messages.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { pollOnce } from "../../../src/poll/poll.ts";
import { escalate } from "../../../src/tick/escalate.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EM = "55555555-5555-4555-8555-555555555555";
const TL = "22222222-2222-4222-8222-222222222222";
const HOUR = 3_600_000;
const START = 1_000_000;

function rig() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const configPath = join(home, ".devd", "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
      projects: { P: { repo: "/p" } },
    }),
  );
  const config = loadConfig(configPath);
  if (!config.ok) throw new Error("config refused");
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(START);
  const open = () => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };
  const first = open();
  const seat = (id: string, name: string, role: "em" | "tl", project: string | null) =>
    first.insertSession({
      session_id: id,
      name,
      role,
      card_id: null,
      project,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
  seat(EM, "em", "em", null);
  seat(TL, "tl:P", "tl", "P");
  first.close();

  async function ask(session: string | null, to: string, extra: string[] = []) {
    let err = "";
    const deps: CliDeps = {
      clock,
      env:
        session === null
          ? { HOME: home }
          : { HOME: home, DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: session },
      cwd: "/nonexistent",
      out: () => {},
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no runner");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
    };
    expect(messages.askCommandWith).toBeDefined();
    const text = to === "owner" ? "BLOCKED q" : "q";
    const cls = to === "owner" ? ["--class", "goal"] : [];
    const code = await messages.askCommandWith(async () => {})([to, text, ...cls, ...extra], deps);
    return { code, err };
  }

  /** One tick pass of the escalation step, on a store opened on the same file. */
  async function tick(store: Store) {
    const errors: string[] = [];
    await escalate(
      "P",
      {
        store,
        life: { clock },
        tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        escalation: { to: [], afterTicks: 1 },
        tally: { notices: 0 },
      },
      [],
      (_card, error) => errors.push(String(error)),
    );
    expect(errors).toEqual([]);
  }
  const poll = (store: Store) =>
    pollOnce({
      store,
      clock,
      config: config.value,
      env: {},
      tracker: () => {
        throw new Error("no tracker");
      },
    });
  const advance = (ms: number) => clock.advance(ms);
  return { ask, tick, poll, advance, open, clock };
}

const defaults = (s: Store) =>
  s.messagesOf([EM]).filter((m) => m.from_addr === "owner" && m.text.includes("skip card"));
const toOwner = (s: Store) => s.messagesOf(["owner"]).filter((m) => m.to_addr === "owner");

describe("an ask to the owner takes its default after the timeout", () => {
  test("stores the default and a deadline 4 h out, or --timeout hours out", async () => {
    const r = rig();
    expect((await r.ask(EM, "owner", ["--default", "skip card"])).code).toBe(0);
    expect((await r.ask(EM, "owner", ["--default", "skip card", "--timeout", "1.5"])).code).toBe(0);
    const s = r.open();
    const [a, b] = toOwner(s);
    expect(s.ownerAskDefault(a?.id ?? 0)).toMatchObject({
      default_text: "skip card",
      deadline_at: START + 4 * HOUR,
    });
    expect(s.ownerAskDefault(b?.id ?? 0)?.deadline_at).toBe(START + 1.5 * HOUR);
    s.close();
  });

  test("refuses a --timeout that is not a positive number", async () => {
    const r = rig();
    for (const bad of ["0", "-1", "abc", "", "1h"]) {
      const res = await r.ask(EM, "owner", ["--default", "skip card", `--timeout=${bad}`]);
      expect(res.code).toBe(1);
    }
    const s = r.open();
    expect(toOwner(s)).toEqual([]);
    s.close();
  });

  test("an ask to the owner without --default exits 1 and stores nothing", async () => {
    const r = rig();
    const res = await r.ask(EM, "owner");
    expect(res.code).toBe(1);
    expect(res.err).toContain("--default");
    const s = r.open();
    expect(s.messagesOf(["owner", "em", "tl:P"])).toEqual([]);
    s.close();
  });

  test("with --timeout 1 the tick sends no default before 1 h and one at 1 h", async () => {
    const r = rig();
    await r.ask(EM, "owner", ["--default", "skip card", "--timeout", "1"]);
    const s = r.open();
    r.advance(HOUR - 1);
    await r.tick(s);
    expect(defaults(s)).toEqual([]);
    r.advance(1);
    await r.tick(s);
    await r.tick(s);
    expect(defaults(s).length).toBe(1);
    s.close();
  });

  test("the default goes to the asker once, across ticks and a restart", async () => {
    const r = rig();
    await r.ask(EM, "owner", ["--default", "skip card"]);
    let s = r.open();
    r.advance(4 * HOUR - 1);
    await r.tick(s);
    expect(defaults(s).length).toBe(0);
    r.advance(1);
    await r.tick(s);
    const [sent] = defaults(s);
    expect(sent?.to_addr).toBe(EM);
    expect(sent?.text).toContain("skip card");
    expect(s.ownerAskDefault(toOwner(s)[0]?.id ?? 0)?.resolved_at).toBe(START + 4 * HOUR);
    s.close();
    s = r.open();
    r.advance(HOUR);
    await r.tick(s);
    expect(defaults(s).length).toBe(1);
    s.close();
  });

  test("the owner gets no second message and no escalation up to 8 h", async () => {
    const r = rig();
    await r.ask(EM, "owner", ["--default", "skip card"]);
    const s = r.open();
    for (let h = 1; h <= 8; h++) {
      r.advance(HOUR);
      await r.tick(s);
      await r.poll(s);
    }
    expect(toOwner(s).length).toBe(1);
    expect(
      s.messagesOf(["owner", "em", "lead"]).some((m) => m.text.includes("escalated from ask")),
    ).toBe(false);
    s.close();
  });

  test("an answer before the deadline cancels the default", async () => {
    const r = rig();
    expect((await r.ask(EM, "owner", ["--default", "skip card"])).code).toBe(0);
    const s = r.open();
    const ask = toOwner(s)[0];
    r.advance(HOUR);
    s.addMessage({
      kind: "session-answer",
      type: "message",
      from: "owner",
      to: EM,
      text: "do it",
      reply_to: ask?.id ?? 0,
    });
    r.advance(4 * HOUR);
    await r.tick(s);
    expect(defaults(s)).toEqual([]);
    s.close();
  });

  test("an unanswered owner ask with no default is never re-sent and gets no default", async () => {
    const r = rig();
    const s = r.open();
    s.addMessage({
      kind: "session-ask",
      type: "ask",
      from: EM,
      to: "owner",
      text: "BLOCKED old",
      class: "goal",
    });
    const before = s.messagesOf(["owner", "em", "lead"]).length;
    for (let h = 1; h <= 8; h++) {
      r.advance(HOUR);
      await r.tick(s);
      await r.poll(s);
    }
    expect(s.messagesOf(["owner", "em", "lead"]).length).toBe(before);
    s.close();
  });

  test("an ask to em, to tl and to an Engineer needs no --default; em and tl escalate, the Engineer ask does not", async () => {
    const r = rig();
    expect((await r.ask(TL, "em")).code).toBe(0);
    expect((await r.ask(EM, "tl:P")).code).toBe(0);
    expect((await r.ask(EM, "eng:A-1")).code).toBe(0);
    const s = r.open();
    const idTo = (to: string) => s.messagesOf([to]).find((m) => m.type === "ask")?.id ?? 0;
    const ids = { em: idTo("em"), tl: idTo("tl:P"), eng: idTo("eng:A-1") };
    r.advance(1000 * HOUR);
    await r.poll(s);
    const levels = (id: number) =>
      s
        .eventsOfKind("ask.escalated")
        .filter((e) => e.data.message === id)
        .map((e) => e.data.level);
    expect(levels(ids.em)).toEqual(["lead"]);
    expect(levels(ids.tl)).toEqual(["em"]);
    expect(levels(ids.eng)).toEqual([]);
    s.close();
  });

  test("an ask to the owner from a caller outside a session also needs --default", async () => {
    const r = rig();
    const res = await r.ask(null, "owner");
    expect(res.code).toBe(1);
    expect(res.err).toContain("--default");
    const s = r.open();
    expect(toOwner(s)).toEqual([]);
    s.close();
  });
});
