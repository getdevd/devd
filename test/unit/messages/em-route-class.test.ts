/** With the operator on, only owner items reach em; every other send goes to ops. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { describeConfigError, loadConfig } from "../../../src/core/config.ts";
import type { MessageKind } from "../../../src/core/message-kinds.ts";
import { ok } from "../../../src/core/result.ts";
import { type MessageRow, type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { pollOnce } from "../../../src/poll/poll.ts";
import { pointsToPane } from "../../../src/sessions/lifecycle.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EM = "00000000-0000-4000-8000-0000000000e1";
const OPS = "00000000-0000-4000-8000-0000000000c1";
const TL = "00000000-0000-4000-8000-0000000000a1";
const ENG = "00000000-0000-4000-8000-000000000001";
const base: NewSession = {
  session_id: ENG,
  name: "eng:A-1",
  role: "engineer",
  card_id: "A-1",
  project: "p1",
  machine: "hq",
  runtime: "fake",
  handle: ENG,
  cwd: "/w",
  status: "running",
  started_at: 1,
};
function world(operator = true) {
  const clock = new FakeClock(5_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  const config = {
    claude_model: "m",
    machines: { hq: { slots: 4 } },
    projects: { p1: { repo: "/p" } },
    operator: { enabled: operator },
  };
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.setOperatorOn(operator);
  store.insertSession(base);
  store.insertSession({ ...base, session_id: EM, name: "em", role: "em", card_id: null });
  store.insertSession({ ...base, session_id: OPS, name: "ops", role: "operator", card_id: null });
  store.insertSession({ ...base, session_id: TL, name: "tl:p1", role: "tl", card_id: null });
  const unexpected = async (): Promise<never> => {
    throw new Error("no session is started");
  };
  const runner: SessionRunner = {
    start: unexpected,
    resume: unexpected,
    stop: unexpected,
    idle: unexpected,
    pane: unexpected,
    sendKeys: unexpected,
    activity: unexpected,
    machineSessions: unexpected,
    outsideWork: unexpected,
    once: unexpected,
    detach: unexpected,
    usage: async () => ok(null),
    buckets: async () => ok(null),
    status: async () => ok("running"),
  };
  async function cli(argv: readonly string[], session?: string) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: {
        HOME: home,
        ...(session === undefined
          ? {}
          : { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: session }),
      },
      cwd: home,
      out: (t) => {
        out += t;
      },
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
      runner: () => runner,
      codeHost: () => {
        throw new Error("no code host");
      },
      git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  const loaded = loadConfig(join(home, ".devd", "config.json"));
  if (!loaded.ok) throw new Error("config");
  return { store, cli, clock, config: loaded.value };
}

/** Whether a pointer is typed into the em pane for the stored message. */
function points(w: ReturnType<typeof world>, m: MessageRow): boolean {
  const em = w.store.getSession(EM);
  if (em === null) throw new Error("no em row");
  return pointsToPane(em, m, true);
}

const send = (s: Store, kind: MessageKind, from = "ops", to = "em") =>
  s.addDevdMessage({ kind, type: "message", from, to, text: kind });

describe("the kinds sent to em keep their route", () => {
  test("the kinds sent to em before the table keep their route: owner kinds stay, the rest go to ops", () => {
    // [kind, where the store keeps it with the operator on]
    const sentToEm: [MessageKind, "em" | "ops" | "read"][] = [
      ["digest-due", "em"],
      ["owner-reminder", "em"],
      ["owner-decisions-open", "em"],
      ["owner-push-backlog", "em"],
      ["config-changed", "ops"],
      ["tick-error-run", "ops"],
      ["bun-pin-drift", "ops"],
      ["card-landed", "read"],
    ];
    for (const [kind, route] of sentToEm) {
      const w = world();
      const row = w.store.getMessage(send(w.store, kind));
      expect(row?.to_addr).toBe(route === "em" ? "em" : "ops");
      expect(row?.acked_at === null).toBe(route !== "read");
    }
  });
});

describe("routing to em with the operator on", () => {
  test("a code send of config-changed and of tick-error-run is stored to ops, and no pointer", () => {
    const w = world();
    const a = w.store.getMessage(send(w.store, "config-changed"));
    const b = w.store.getMessage(send(w.store, "tick-error-run"));
    expect([a?.to_addr, b?.to_addr]).toEqual(["ops", "ops"]);
    for (const m of [a, b]) expect(m && points(w, m)).toBe(false);
    const off = world(false);
    expect(off.store.getMessage(send(off.store, "config-changed"))?.to_addr).toBe("em");
  });

  test("the operator's plain tell and ask to em are refused with nothing stored", async () => {
    const w = world();
    const tell = await w.cli(["tell", "em", "FRX-1 is running"], OPS);
    expect(tell.code).toBe(1);
    expect(tell.err).toContain("em is the owner's window");
    const ask = await w.cli(["ask", "em", "pointer control"], OPS);
    expect(ask.code).toBe(1);
    expect(w.store.maxMessageId()).toBe(0);
  });

  test("the operator's ask with an owner class is stored unread to em; a lead's goes to ops", async () => {
    const w = world();
    expect((await w.cli(["ask", "em", "approve X?", "--kind", "owner-decision"], OPS)).code).toBe(
      0,
    );
    const row = w.store.getMessage(1);
    expect(row).toMatchObject({ to_addr: "em", type: "ask", message_class: "owner-decision" });
    expect(row?.acked_at).toBeNull();
    expect(row?.message_kind).toBe("session-ask");
    expect(row && points(w, row)).toBe(false);
    expect((await w.cli(["ask", "em", "approve X?", "--kind", "owner-decision"], TL)).code).toBe(0);
    const lead = w.store.getMessage(2);
    expect(lead?.to_addr).toBe("ops");
    expect(lead && "message_class" in lead).toBe(false);
    expect(lead && points(w, lead)).toBe(false);
  });

  test("a lead's ask with no kind goes to ops; its first reply to an open ask from em stays at em", async () => {
    const w = world();
    expect((await w.cli(["ask", "em", "may I park MOX-1?"], TL)).code).toBe(0);
    expect(w.store.getMessage(1)?.to_addr).toBe("ops");
    const open = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: TL,
      text: "status?",
    });
    expect((await w.cli(["tell", "em", "yes", "--reply-to", String(open)], TL)).code).toBe(0);
    const reply = w.store.getMessage(open + 1);
    expect(reply?.to_addr).toBe("em");
    expect(reply && points(w, reply)).toBe(false);
  });

  test("the operator's first reply to an ask from em is not refused", async () => {
    const w = world();
    const open = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: OPS,
      text: "status?",
    });
    expect((await w.cli(["tell", "em", "idle", "--reply-to", String(open)], OPS)).code).toBe(0);
    expect(w.store.getMessage(open + 1)?.to_addr).toBe("em");
    expect((await w.cli(["tell", "em", "more", "--reply-to", String(open)], OPS)).code).toBe(1);
  });

  test("waiting messages move when the operator is switched on", () => {
    const w = world(false);
    const kinds: MessageKind[] = ["digest-due", "config-changed", "bun-pin-drift"];
    for (const kind of kinds) send(w.store, kind);
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: OPS,
      to: "em",
      text: "kindless",
    });
    w.store.setOperatorOn(true);
    expect(w.store.moveWaitingMessages("on")).toBe(3);
    expect(w.store.messagesOf(["em"]).map((m) => m.message_kind ?? "kindless")).toEqual([
      "digest-due",
    ]);
  });

  test("a reply to a closed ask, or a second reply, is not exempt; an escalation keeps its class", () => {
    const w = world();
    const open = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: TL,
      text: "status?",
    });
    w.store.settleAsk(open);
    const late = w.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: TL,
      to: "em",
      text: "ok",
      reply_to: open,
    });
    expect(w.store.getMessage(late)?.to_addr).toBe("ops");
    const owned = w.store.addDevdMessage({
      kind: "ask-escalated",
      type: "ask",
      from: "tl:p1",
      to: "em",
      text: "escalated",
      message_class: "owner-decision",
    });
    const plain = w.store.addDevdMessage({
      kind: "ask-escalated",
      type: "ask",
      from: "tl:p1",
      to: "em",
      text: "escalated",
    });
    expect([w.store.getMessage(owned)?.to_addr, w.store.getMessage(plain)?.to_addr]).toEqual([
      "em",
      "ops",
    ]);
  });
});

describe("a record and a lead-action kind to a lead", () => {
  test("a record is stored read and quiet with the operator off, then on; ci-failed stays loud", () => {
    for (const operator of [false, true]) {
      const w = world(operator);
      const rec = w.store.getMessage(send(w.store, "card-landed", "tick", "tl:x"));
      expect(rec).toMatchObject({ to_addr: "tl:x", quiet: 1 });
      expect(rec?.acked_at).not.toBeNull();
      const loud = w.store.getMessage(send(w.store, "ci-failed", "tick", "tl:x"));
      expect(loud).toMatchObject({ to_addr: "tl:x" });
      expect(loud?.acked_at).toBeNull();
      expect(loud && "quiet" in loud).toBe(false);
    }
  });
});

describe("the config key quiet_kinds", () => {
  test("a config that sets it fails with the route-table text", () => {
    const path = join(tempDir(), "config.json");
    writeFileSync(path, JSON.stringify({ messages: { quiet_kinds: ["card-landed"] } }));
    const loaded = loadConfig(path);
    expect(loaded.ok).toBe(false);
    if (!loaded.ok)
      expect(describeConfigError(loaded.error)).toContain(
        "messages.quiet_kinds is replaced by the route table",
      );
  });
});

describe("escalation by handler", () => {
  const MIN = 60_000;
  const later = (w: ReturnType<typeof world>) => {
    w.clock.advance(24 * 60 * MIN);
    return pollOnce({
      store: w.store,
      clock: w.clock,
      config: w.config,
      env: {},
      tracker: () => {
        throw new Error("no tracker");
      },
    });
  };

  test("an owner-decision ask goes em, lead, owner with its class; a classless ask moves to ops", async () => {
    const w = world();
    const id = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: OPS,
      to: "em",
      text: "approve X?",
      message_class: "owner-decision",
    });
    await later(w);
    const toLead = w.store.messagesOf(["lead"]).filter((m) => m.escalated_from === id);
    expect(toLead).toHaveLength(1);
    expect(toLead[0]).toMatchObject({
      message_kind: "ask-escalated",
      message_class: "owner-decision",
    });
    await later(w);
    const toOwner = w.store.messagesOf(["owner"]).filter((m) => m.escalated_from === toLead[0]?.id);
    expect(toOwner).toHaveLength(1);
    expect(toOwner[0]?.message_class).toBe("owner-decision");

    const old = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: OPS,
      to: "em",
      text: "pointer control",
    });
    await later(w);
    expect(w.store.getMessage(old)?.to_addr).toBe("ops");
    // It never goes to the lead; at ops it waits and then goes up to the owner, once.
    expect(w.store.messagesOf(["lead"]).filter((m) => m.escalated_from === old)).toEqual([]);
    const fromOps = w.store.messagesOf(["owner"]).filter((m) => m.escalated_from === old);
    expect(fromOps).toHaveLength(1);
    expect(fromOps[0]?.from_addr).toBe("ops");
  });

  test("an ask whose class is owner-facing keeps its class through the hop to em", async () => {
    const w = world();
    const id = w.store.addMessage({
      kind: "session-ask",
      message_class: "owner-decision",
      type: "ask",
      from: "tick",
      to: "tl:p1",
      text: "open decisions",
    });
    await later(w);
    const hop = w.store.messagesOf(["em", "ops"]).find((m) => m.escalated_from === id);
    expect(hop).toMatchObject({ to_addr: "em", message_class: "owner-decision" });
  });

  test("a classless ask that waits at lead is moved to ops too", async () => {
    const w = world();
    const id = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p1",
      to: "lead",
      text: "old ask",
    });
    await later(w);
    expect(w.store.getMessage(id)?.to_addr).toBe("ops");
    expect(w.store.messagesOf(["owner"]).filter((m) => m.escalated_from === id)).toEqual([]);
  });
});
