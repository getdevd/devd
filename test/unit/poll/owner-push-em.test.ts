import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { pushOwnerMessages } from "../../../src/poll/owner-push.ts";
import { readOwnerReplies } from "../../../src/poll/owner-reply.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { receiveOnly, sendOnly } from "../../helpers/send-only-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Row = { id: string; name: string; role: "em" | "tl"; status: "running" | "gone" };
const EM: Row = { id: "em1", name: "em", role: "em", status: "running" };
const TL: Row = { id: "tl1", name: "tl:devd", role: "tl", status: "running" };

/** Lifts the 400 character push rule for the tests that check chunking of long EM texts. */
const LONG = Number.POSITIVE_INFINITY;

async function world(rows: Row[], failOn: number[] = [], maxText?: number) {
  const dir = tempDir();
  mkdirSync(join(dir, ".devd"));
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const file = join(dir, "push.json");
  writeFileSync(file, JSON.stringify({ token: "t", chat_id: "c" }));
  mkdirSync(join(dir, "locks"));
  writeFileSync(join(dir, ".devd", "config.json"), "{}");
  for (const r of rows)
    store.insertSession({
      session_id: r.id,
      name: r.name,
      role: r.role,
      card_id: null,
      project: null,
      machine: "local",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: r.status,
      started_at: clock.now(),
    });
  const sent: string[] = [];
  const pushes: { text: string; buttons?: true }[] = [];
  const warnings: string[] = [];
  let calls = 0;
  const call = () =>
    pushOwnerMessages({
      store,
      clock,
      config: { owner_push: { transport_url: "http://owner.test" } },
      env: {},
      transport: sendOnly(async ({ text, buttons }) => {
        calls++;
        pushes.push(buttons === true ? { text, buttons } : { text });
        if (failOn.includes(calls)) return err("boom");
        sent.push(text);
        return ok(100 + calls);
      }),
      lockDir: join(dir, "locks"),
      warn: (l) => warnings.push(l),
      ...(maxText === undefined ? {} : { maxText }),
    });
  await call();
  const tell = (from: string, text: string, type: "message" | "ask" = "message") =>
    store.addMessage({ kind: "session-tell", type, from, to: "owner", text });
  const events = () => store.eventsOfKind("owner.push").map((e) => e.data);
  const readReplies = (
    updates: { updateId: number; chatId: string; text: string; replyTo: number }[],
  ) =>
    readOwnerReplies({
      store,
      clock,
      config: { owner_push: { transport_url: "http://owner.test" } },
      env: {},
      lockDir: join(dir, "locks"),
      warn: () => {},
      transport: receiveOnly(
        updates.map((u) => ({
          id: u.updateId,
          cursor: u.updateId + 1,
          text: u.text,
          replyTo: u.replyTo,
          ...(u.chatId === "c" ? {} : { foreign: true }),
        })),
      ),
    });
  const inboxOf = async (session: string) => {
    let out = "";
    const never = (what: string) => () => {
      throw new Error(`no ${what}`);
    };
    const deps: CliDeps = {
      clock,
      env: { HOME: dir, DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: session },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: () => {},
      which: () => null,
      tracker: never("tracker"),
      reviewer: never("reviewer"),
      verifyResults: storedVerifyResults,
      runner: never("runner"),
      git: gitRunner,
      codeHost: never("code host"),
      readStdin: async () => "",
    };
    await main(["inbox", "--peek"], deps);
    return out;
  };
  return {
    store,
    clock,
    inboxOf,
    pushes,
    readReplies,
    sent,
    warnings,
    call,
    tell,
    events,
    calls: () => calls,
  };
}

const c = (ch: string, n: number) => ch.repeat(n);
/** A tagged text of `n` characters. */
const tagged = (ch: string, n: number) => `BLOCKED ${c(ch, n - 8)}`;

describe("EM messages reach the owner word for word", () => {
  test("a tell and an ask are pushed as written with their Telegram ids", async () => {
    const w = await world([EM]);
    const a = w.tell("em1", "BLOCKED: Hi, the build is green.");
    const b = w.tell("em", "BLOCKED: Ship it?", "ask");
    await w.call();
    expect(w.sent).toEqual(["BLOCKED: Hi, the build is green.", "BLOCKED: Ship it?"]);
    expect(w.events()).toEqual([
      { message: a, telegram: 101 },
      { message: b, telegram: 102 },
    ]);
  });

  test("tags are not rewritten", async () => {
    const w = await world([EM]);
    for (const t of ["BLOCKED: x", "RELEASE: y", "SUMMARY z"]) w.tell("em1", t);
    await w.call();
    expect(w.sent).toEqual(["BLOCKED: x", "RELEASE: y", "SUMMARY z"]);
  });

  test("a 1000 character text is not cut", async () => {
    const w = await world([EM], [], LONG);
    w.tell("em1", tagged("a", 1000));
    await w.call();
    expect(w.sent).toEqual([tagged("a", 1000)]);
  });

  test("a text over 4096 characters goes out in order with one event", async () => {
    const w = await world([EM], [], LONG);
    w.tell("em1", tagged("c", 5000));
    await w.call();
    expect(w.sent.map((s) => s.length)).toEqual([4096, 904]);
    expect(w.events()).toHaveLength(1);
    expect(w.events()[0]?.telegram).toBe(102);
  });

  test("a chunk ends at the last newline from index 1", async () => {
    const w = await world([EM], [], LONG);
    w.tell("em1", `${tagged("a", 2000)}\n${c("b", 1500)}\n${c("c", 400)}\n${c("d", 300)}`);
    w.tell("em1", `${tagged("a", 4000)}\n${c("b", 200)}`);
    // A newline at index 4096 is out of reach of the search, so the cut is hard.
    w.tell("em1", `${tagged("e", 4096)}\n${c("f", 5000)}`);
    await w.call();
    expect(w.sent).toEqual([
      `${tagged("a", 2000)}\n${c("b", 1500)}\n${c("c", 400)}`,
      c("d", 300),
      tagged("a", 4000),
      c("b", 200),
      tagged("e", 4096),
      `\n${c("f", 4095)}`,
      c("f", 905),
    ]);
  });

  test("a failed first chunk is retried whole at the next call", async () => {
    const w = await world([EM], [1], LONG);
    const id = w.tell("em1", tagged("c", 9000));
    await w.call();
    expect(w.calls()).toBe(1);
    expect(w.events()).toEqual([]);
    expect(w.warnings).toEqual([`owner push: message ${id} not sent: boom`]);
    await w.call();
    expect(w.sent.map((s) => s.length)).toEqual([4096, 4096, 808]);
    expect(w.events()).toHaveLength(1);
  });

  test("a failed later chunk records the last chunk sent and stops", async () => {
    const w = await world([EM], [2], LONG);
    const id = w.tell("em1", tagged("c", 9000));
    await w.call();
    expect(w.calls()).toBe(2);
    expect(w.events()).toEqual([{ message: id, telegram: 101 }]);
    expect(w.warnings).toEqual([`owner push: message ${id} chunk 2 not sent: boom`]);
    await w.call();
    expect(w.calls()).toBe(2);
  });

  test("a blank text is acked, not pushed, and takes no place", async () => {
    const w = await world([EM]);
    const blank = w.tell("em1", "  \n");
    w.tell("em1", "BLOCKED next");
    await w.call();
    expect(w.sent).toEqual(["BLOCKED next"]);
    expect(w.events()).toHaveLength(1);
    expect(w.warnings).toEqual([]);
    expect(w.store.getMessage(blank)?.acked_at).not.toBeNull();

    const v = await world([EM]);
    v.tell("em1", "");
    for (const t of ["m1", "m2", "m3", "m4", "m5"]) v.tell("em1", `BLOCKED ${t}`);
    await v.call();
    expect(v.sent).toEqual(["m1", "m2", "m3", "m4", "m5"].map((t) => `BLOCKED ${t}`));
  });

  test("NO_REPLY from an EM is dropped, acked and uses no place", async () => {
    const w = await world([EM]);
    const a = w.tell("em1", "NO_REPLY");
    const b = w.tell("em", "  NO_REPLY\n", "ask");
    await w.call();
    expect(w.sent).toEqual([]);
    expect(w.events()).toEqual([]);
    for (const id of [a, b]) expect(w.store.getMessage(id)?.acked_at).not.toBeNull();
    expect(w.store.refusedPushes()).toEqual([]);
    await w.call();
    expect(w.sent).toEqual([]);
  });

  test("NO_REPLY from a gone EM is dropped too", async () => {
    const w = await world([{ ...EM, status: "gone" }]);
    const ids = [w.tell("em1", "NO_REPLY"), w.tell("em1", "NO_REPLY", "ask")];
    await w.call();
    expect(w.sent).toEqual([]);
    expect(w.events()).toEqual([]);
    for (const id of ids) expect(w.store.getMessage(id)?.acked_at).not.toBeNull();
  });

  test("other texts go word for word; a non-EM NO_REPLY ask is an action", async () => {
    const w = await world([EM]);
    w.tell("em1", "BLOCKED NO_REPLY please");
    w.tell("em1", "BLOCKED no_reply");
    const poll = w.tell("poll", "BLOCKED NO_REPLY", "ask");
    await w.call();
    expect(w.sent).toEqual(["BLOCKED NO_REPLY please", "BLOCKED no_reply", "BLOCKED NO_REPLY"]);
    expect(w.store.getMessage(poll)?.acked_at).toBeNull();
  });

  test("a NO_REPLY does not use one of the 5 places", async () => {
    const w = await world([EM]);
    w.tell("em1", "NO_REPLY");
    for (const t of ["m1", "m2", "m3", "m4", "m5"]) w.tell("em1", `BLOCKED ${t}`);
    await w.call();
    expect(w.sent).toEqual(["m1", "m2", "m3", "m4", "m5"].map((t) => `BLOCKED ${t}`));
  });

  test("no status or summary is pushed after 2 hours", async () => {
    const w = await world([EM]);
    w.store.appendEvent("card.done", { card: "MOX-1" });
    w.store.appendEvent("milestone.reached", { text: "Beta is out." });
    w.clock.advance(2 * 3_600_000);
    await w.call();
    expect(w.sent).toEqual([]);
    expect(w.store.eventsOfKind("owner.status")).toEqual([]);
  });

  test("a tech lead tell is held while an EM runs and listed for the EM", async () => {
    const w = await world([EM, TL]);
    const id = w.tell("tl:devd", "SHIPPED: x");
    await w.call();
    expect(w.sent).toEqual([]);
    expect(await w.inboxOf("em1")).toContain(`${id}  message`);
  });

  test("without an EM the tech lead tell is refused for its role, not held", async () => {
    const w = await world([TL]);
    const id = w.tell("tl:devd", "BLOCKED: x");
    await w.call();
    expect(w.sent).toEqual([]);
    expect(w.store.refusedPushes().map((r) => r.reason)).toEqual(["role"]);
    expect(w.store.getMessage(id)?.acked_at).not.toBeNull();
  });

  test("a tech lead message is held while an EM runs", async () => {
    const w = await world([EM, TL, { id: "tl0", name: "tl:old", role: "tl", status: "gone" }]);
    const ids = [
      w.tell("tl1", "SHIPPED: MOX-1 is done"),
      w.tell("tl:devd", "SHIPPED: MOX-1 is done"),
      w.tell("tl0", "SHIPPED: old"),
    ];
    await w.call();
    expect(w.sent).toEqual([]);
    for (const id of ids) expect(w.store.getMessage(id)?.acked_at).toBeNull();
  });

  test("a gone EM still speaks word for word and holds no one back", async () => {
    const w = await world([{ ...EM, status: "gone" }, TL]);
    w.tell("em1", "BLOCKED: Nothing needs you today.");
    w.tell("tl1", "BLOCKED: x");
    await w.call();
    expect(w.sent).toEqual(["BLOCKED: Nothing needs you today."]);
    expect(w.store.refusedPushes().map((r) => r.reason)).toEqual(["role"]);
  });

  test("at most 5 messages per call, counted as messages", async () => {
    const w = await world([EM], [], LONG);
    w.tell("em1", "BLOCKED m1");
    w.tell("em1", tagged("c", 5000));
    for (const t of ["m3", "m4", "m5", "m6", "m7"]) w.tell("em1", `BLOCKED ${t}`);
    await w.call();
    expect(w.sent.map((s) => s.slice(-2))).toEqual(["m1", "cc", "cc", "m3", "m4", "m5"]);
    expect(w.events()).toHaveLength(5);
    w.sent.length = 0;
    await w.call();
    expect(w.sent).toEqual(["BLOCKED m6", "BLOCKED m7"]);
  });

  test("devd's own senders are cut at 300 characters and held when untagged", async () => {
    const w = await world([EM]);
    w.tell("poll", "hello");
    w.tell("poll", "BLOCKED Ship it?", "ask");
    w.tell("poll", `BLOCKED: ${c("z", 391)}`);
    w.tell("poll", "SUMMARY y");
    await w.call();
    expect(w.sent[0]).toBe("BLOCKED Ship it?");
    expect(w.sent[1]?.length).toBe(300);
    expect(w.sent[1]?.endsWith("…")).toBe(true);
    expect(w.sent[2]).toBe("SUMMARY y");
    expect(w.sent).toHaveLength(3);
  });

  test("only an EM ask carries buttons, on its last chunk", async () => {
    const w = await world([EM], [], LONG);
    w.tell("em1", "BLOCKED: Ship it?", "ask");
    w.tell("em1", "BLOCKED: Done.");
    w.tell("poll", "BLOCKED: Ship it?", "ask");
    w.tell("em1", tagged("a", 5000), "ask");
    await w.call();
    expect(w.pushes.map((p) => p.buttons === true)).toEqual([true, false, false, false, true]);
    expect(w.pushes.map((p) => p.text)).toEqual([
      "BLOCKED: Ship it?",
      "BLOCKED: Done.",
      "BLOCKED: Ship it?",
      expect.any(String),
      expect.any(String),
    ]);
  });

  test("an ask from the name em, or from a gone EM row, carries buttons", async () => {
    const w = await world([EM]);
    w.tell("em", "BLOCKED: One?", "ask");
    await w.call();
    const g = await world([{ ...EM, status: "gone" }]);
    g.tell("em1", "BLOCKED: Two?", "ask");
    await g.call();
    expect(w.pushes.at(-1)).toEqual({ text: "BLOCKED: One?", buttons: true });
    expect(g.pushes.at(-1)).toEqual({ text: "BLOCKED: Two?", buttons: true });
  });

  test("a failed later chunk leaves the ask with no buttons and a typed reply answers it", async () => {
    const w = await world([EM], [2], LONG);
    const id = w.tell("em1", tagged("c", 9000), "ask");
    await w.call();
    expect(w.pushes).toHaveLength(2);
    expect(w.pushes[0]?.buttons).toBeUndefined();
    await w.readReplies([{ updateId: 1, chatId: "c", text: "Yes", replyTo: 101 }]);
    const answers = w.store.messagesOf(["owner"]).filter((m) => m.reply_to === id);
    expect(answers.map((m) => m.text)).toEqual(["Yes"]);
  });
});
