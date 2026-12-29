/** One rule says which pending messages may start a turn of a team lead or the EM. */
import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { promptHook } from "../../../src/cli/hook-messages.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { type MessageRow, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { dueFor } from "../../../src/tick/message-wake.ts";
import { boxOf, EMPTY } from "../../helpers/pane-fixtures.ts";
import { NO_GIT } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const TL = "00000000-0000-4000-8000-0000000000a1";
const EM = "00000000-0000-4000-8000-0000000000a2";
const unexpected = async (): Promise<never> => {
  throw new Error("not scripted");
};
const unused = (): never => {
  throw new Error("not used");
};

type Sent = {
  readonly from: string;
  readonly type?: "message" | "ask";
  readonly urgency?: "low" | "med" | "high";
  readonly replyTo?: number;
};

function world(opts: { operator?: boolean; batch?: number } = {}) {
  const home = tempDir("devd-due-rule-");
  mkdirSync(join(home, ".devd", "waits"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-sonnet-5-5",
      projects: { devd: { repo: "/r/o/devd" } },
      operator: { enabled: opts.operator === true },
      hook: { batch_minutes: { tl: opts.batch ?? 3, em: opts.batch ?? 3 } },
    }),
  );
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const typed: string[] = [];
  let box = "";
  const runner: SessionRunner = {
    start: unexpected,
    usage: async () => ok(null),
    buckets: async () => ok(null),
    idle: unexpected,
    machineSessions: unexpected,
    outsideWork: unexpected,
    detach: unexpected,
    once: unexpected,
    resume: unexpected,
    stop: unexpected,
    status: async () => ok("running"),
    activity: async () => ok({ quiet_s: 0, tool_running: false }),
    pane: async () => ok(box === "" ? EMPTY : boxOf(box)),
    sendKeys: async (_ref, key) => {
      if (typeof key === "object") {
        box = key.text;
        typed.push(key.text);
      } else if (key === "Enter") box = "";
      else return err({ kind: "pane-failed", detail: "unexpected key" });
      return ok(undefined);
    },
  };
  const sessions: [string, string, "tl" | "em", string | null][] = [
    [TL, "tl:devd", "tl", "devd"],
    [EM, "em", "em", null],
  ];
  for (const [id, name, role, project] of sessions) {
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: null,
      project,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: tempDir(),
      status: "running",
      started_at: NOW - 1000,
      secret_hash: hashSessionSecret("s"),
    });
    store.setIdleSince(id, NOW - 10 * MIN);
  }
  const out: string[] = [];
  const deps = (id: string, role: string): CliDeps => ({
    clock,
    env: {
      HOME: home,
      DEVD_SESSION_ID: id,
      DEVD_SESSION_SECRET: "s",
      DEVD_ROLE: role,
      DEVD_PROJECT: "devd",
    },
    cwd: home,
    out: (t) => out.push(t),
    err: () => {},
    which: () => null,
    tracker: unused,
    reviewer: unused,
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: () => NO_GIT,
    codeHost: unused,
    readStdin: async () => "",
  });
  const send = (s: Sent, to = "tl:devd") =>
    store.addMessage({
      kind:
        s.from === "tick"
          ? "tick-flag-lead"
          : s.replyTo !== undefined
            ? "session-answer"
            : s.type === "ask"
              ? "session-ask"
              : "session-tell",
      type: s.type ?? "message",
      from: s.from,
      to,
      text: `from ${s.from}`,
      ...(s.urgency === undefined ? {} : { urgency: s.urgency }),
      ...(s.replyTo === undefined ? {} : { reply_to: s.replyTo }),
    });
  const hook = async (id = TL, role = "tl", prompt = "") => {
    out.length = 0;
    await promptHook({
      ...deps(id, role),
      readStdin: async () => (prompt === "" ? "" : JSON.stringify({ session_id: id, prompt })),
    });
    return out.join("");
  };
  return { store, send, hook, clock };
}

const row: { role: "tl" } = { role: "tl" };
const config = { hook: { batch_minutes: { tl: 3 } } };
type Held = Pick<MessageRow, "type" | "from_addr" | "reply_to" | "urgency" | "created_at">;
const msg = (over: Partial<Held>, ageMs: number): Held => ({
  type: "message",
  from_addr: "tick",
  reply_to: null,
  urgency: "low",
  created_at: NOW - ageMs,
  ...over,
});

describe("dueFor", () => {
  test("a held machine message waits for the batch time; an ask, a reply and a person do not", () => {
    expect(dueFor(row, [msg({}, MIN)], config, NOW)).toHaveLength(0);
    expect(dueFor(row, [msg({}, 4 * MIN)], config, NOW)).toHaveLength(1);
    expect(dueFor(row, [msg({ type: "ask" }, 1000)], config, NOW)).toHaveLength(1);
    expect(dueFor(row, [msg({ from_addr: "owner" }, 1000)], config, NOW)).toHaveLength(1);
    expect(dueFor(row, [msg({ reply_to: 5 }, 1000)], config, NOW)).toHaveLength(1);
    expect(dueFor(row, [msg({ urgency: "high" }, 1000)], config, NOW)).toHaveLength(1);
  });

  test("the operator session keeps the urgency delay, not the batch time", () => {
    const operator: { role: "operator" } = { role: "operator" };
    expect(dueFor(operator, [msg({}, 4 * MIN)], config, NOW)).toHaveLength(0);
    expect(dueFor(operator, [msg({ urgency: "high" }, 1000)], config, NOW)).toHaveLength(1);
  });

  test("a batch time of 0 makes every message due", () => {
    const zero = { hook: { batch_minutes: { tl: 0 } } };
    expect(dueFor(row, [msg({}, 1000)], zero, NOW)).toHaveLength(1);
  });
});

describe("the prompt hook", () => {
  /** The ids that the hook passes to `recordTlWake`, one entry for each call. */
  const recorded = () => {
    const spy = spyOn(Store.prototype, "recordTlWake");
    return {
      calls: () => spy.mock.calls.map((c) => [c[1], c[3]]),
      restore: () => spy.mockRestore(),
    };
  };

  test("a held message and an ask: the output lists both, the call holds the ask only, cause inbox, pending 2", async () => {
    const w = world();
    const spy = recorded();
    try {
      w.send({ from: "tick", urgency: "low" });
      const ask = w.send({ from: "eng:A-1", type: "ask", urgency: "low" });
      const out = await w.hook();
      expect(out).toContain("from tick");
      expect(out).toContain("from eng:A-1");
      expect(spy.calls()).toEqual([[[ask], 2]]);
      expect(w.store.listWakes().map((r) => [r.cause, r.pending])).toEqual([["inbox", 2]]);
      expect(w.store.pendingMessages(["tl:devd", TL])).toHaveLength(2);
    } finally {
      spy.restore();
    }
  });

  test("a held message and a prompt the owner typed: no due id, cause owner, pending 1", async () => {
    const w = world();
    const spy = recorded();
    try {
      w.send({ from: "tick", urgency: "low" });
      const out = await w.hook(TL, "tl", "continue");
      expect(out).toContain("from tick");
      expect(spy.calls()).toEqual([[[], 1]]);
      expect(w.store.listWakes().map((r) => [r.cause, r.pending])).toEqual([["owner", 1]]);
    } finally {
      spy.restore();
    }
  });

  test("nothing pending: cause none, pending 0, no output", async () => {
    const w = world();
    expect(await w.hook()).toBe("");
    expect(w.store.listWakes().map((r) => [r.cause, r.pending])).toEqual([["none", 0]]);
  });

  test("a high message makes a cause that is not none", async () => {
    const w = world();
    w.send({ from: "tick", urgency: "high" });
    w.clock.advance(MIN);
    expect(await w.hook()).toContain("from tick");
    expect(w.store.listWakes().map((r) => r.cause)).toEqual(["tick"]);
  });

  test("the EM with one pending ask writes a wake row; with the operator on it prints one count line", async () => {
    const off = world();
    off.send({ from: "eng:A-1", type: "ask" }, "em");
    await off.hook(EM, "em");
    expect(off.store.listWakes().map((r) => [r.session, r.pending])).toEqual([["em", 1]]);
    const on = world({ operator: true });
    on.send({ from: "eng:A-1", type: "ask" }, "em");
    const out = await on.hook(EM, "em");
    expect(out).toBe("devd: 1 pending messages; run devd inbox\n");
    expect(on.store.listWakes().map((r) => [r.session, r.pending])).toEqual([["em", 1]]);
  });
});
