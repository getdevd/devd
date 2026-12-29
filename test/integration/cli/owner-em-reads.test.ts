import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { TlCase } from "../../../src/eval/tl-case.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { deliveryText, ownerPushOf } from "../../../src/messages/render.ts";
import { pushOwnerMessages } from "../../../src/poll/owner-push.ts";
import { readOwnerReplies } from "../../../src/poll/owner-reply.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { sendOnly } from "../../helpers/send-only-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EM = "00000000-0000-4000-8000-0000000000e1";
const TL = "00000000-0000-4000-8000-0000000000f1";
const OTHER = "tl:other";
const HOUR = 60 * 60 * 1000;
/** 2027-01-15 12:00 UTC: outside the default quiet hours. */
const NOON = Date.UTC(2027, 0, 15, 12);

function world(opts: { quiet?: boolean } = {}) {
  const clock = new FakeClock(NOON);
  const home = tempDir();
  const locks = join(home, ".devd", "locks");
  mkdirSync(locks, { recursive: true });
  const em = opts.quiet === true ? { quiet_start: "11:00", quiet_end: "13:00" } : {};
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m", em }));
  const dbPath = join(home, ".devd", "devd.db");
  const open = () => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };
  const db = <T>(body: (s: Store) => T): T => {
    const s = open();
    try {
      return body(s);
    } finally {
      s.close();
    }
  };
  db((s) => {
    const rows: { id: string; name: string; role: "em" | "tl"; project: string | null }[] = [
      { id: EM, name: "em", role: "em", project: null },
      { id: TL, name: "tl:p", role: "tl", project: "p" },
    ];
    for (const { id, name, role, project } of rows)
      s.insertSession({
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
  });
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
  /** Runs one devd command as the EM session. */
  async function run(...args: string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: EM },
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
    const code = await main(args, deps);
    return { code, out, err };
  }
  /** One owner push pass; `transport` set: a configured owner transport. Returns what it sent. */
  async function poll(transport = false) {
    const sent: string[] = [];
    const warned: string[] = [];
    await db((store) =>
      pushOwnerMessages({
        store,
        clock,
        config: transport ? { owner_push: { transport_url: "http://owner.test" } } : {},
        env: {},
        ...(transport
          ? {
              transport: sendOnly(async ({ text }) => {
                sent.push(text);
                return ok(1);
              }),
            }
          : {}),
        lockDir: locks,
        warn: (line) => warned.push(line),
      }),
    );
    return { sent, warned };
  }
  const owner = (
    from: string,
    text: string,
    extra: Partial<Parameters<Store["addMessage"]>[0]> = {},
  ) =>
    db((s) =>
      s.addMessage({ kind: "session-tell", type: "message", from, to: "owner", text, ...extra }),
    );
  const pending = (addrs: string[]) => db((s) => s.pendingMessages(addrs).map((m) => m.id));
  return { clock, home, db, run, poll, owner, pending };
}

describe("the EM reads the owner address when no owner transport exists", () => {
  test("pending rows: owner rows above the EM start, for the EM only, never expired", async () => {
    const w = world();
    const old = w.owner("poll", "BLOCKED: before the start");
    // No `via: "em"` start yet: the EM reads no owner row.
    expect(w.pending(["em", EM])).toEqual([]);
    await w.poll();
    const start = w.db((s) => s.emReadsOwnerAfter());
    expect(start).not.toBeNull();
    const backlog = w.pending(["em", EM]);
    expect(backlog).toHaveLength(1);
    const fromPoll = w.owner("poll", "BLOCKED: disk low");
    const fromConfig = w.owner(EM, "devd config: x changed from 1 to 2");
    const fromAudit = w.owner("owner", "devd audit: stale-message (em): x");
    const fromTl = w.owner(TL, "SUMMARY: tl note");
    const fromEm = w.owner(EM, "BLOCKED: key missing", { class: "BLOCKED" });
    const acked = w.owner("poll", "BLOCKED: acked");
    w.db((s) => s.ackMessages([acked], ["owner"]));
    const ask = w.db((s) =>
      s.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "tl:q",
        to: "owner",
        text: "Spend 20 USD?",
      }),
    );
    const answered = w.db((s) =>
      s.addMessage({
        kind: "session-ask",
        type: "ask",
        from: TL,
        to: "owner",
        text: "Answered ask",
      }),
    );
    w.db((s) =>
      s.addMessage({
        kind: "session-answer",
        type: "message",
        from: "owner",
        to: TL,
        text: "yes",
        reply_to: answered,
      }),
    );
    expect(w.pending(["em", EM])).toEqual([...backlog, fromPoll, fromAudit, fromTl, ask]);
    // What the EM sent to owner is never in its own list.
    expect(w.pending(["em", EM])).not.toContain(fromConfig);
    expect(w.pending(["em", EM])).not.toContain(fromEm);
    expect(w.pending(["em", EM])).not.toContain(old);
    expect(w.pending(["tl:p", TL])).not.toContain(fromPoll);
    // 25 hours later, with the EM gone, the owner rows are still pending; a plain tell expired.
    const tell = w.db((s) =>
      s.addMessage({ kind: "session-tell", type: "message", from: TL, to: "em", text: "plain" }),
    );
    w.clock.advance(25 * HOUR);
    const later = w.pending(["em", EM]);
    expect(later).toContain(fromPoll);
    expect(later).not.toContain(tell);
    const text = w.db((s) => deliveryText(s.pendingMessages(["em", EM])));
    expect(text).toContain(
      `id ${fromPoll}: -> owner [for the owner: devd has no owner channel; write this text in your reply; call PushNotification with its first line]`,
    );
    expect(text).toContain(
      `id ${fromTl}: -> owner [for the owner: devd has no owner channel; write this text in your reply] SUMMARY`,
    );
    expect(text).toContain(`relay the owner's answer with devd answer ${ask} --as-owner`);
    // In quiet hours only URGENT asks for a push.
    const quiet = w.db((s) =>
      deliveryText(
        s.pendingMessages(["em", EM]),
        undefined,
        ownerPushOf(s, { em: { quiet_start: "00:00", quiet_end: "23:59" } }, w.clock.now()),
      ),
    );
    expect(quiet).toContain(
      `id ${fromPoll}: -> owner [for the owner: devd has no owner channel; write this text in your reply] BLOCKED`,
    );
    expect(quiet.split("\n").at(-1)).toMatch(/^Run `devd ack [0-9 ]+` first\./);
  });

  test("only the EM's ack marks an owner row read; clearInbox, inbox and pointers keep it", async () => {
    const w = world();
    await w.poll();
    const row = w.owner("poll", "BLOCKED: disk low");
    expect(w.db((s) => s.ackMessages([row], ["tl:p", TL]))).toMatchObject({
      ok: false,
      error: { kind: "not-yours" },
    });
    const inbox = await w.run("inbox", "--peek");
    expect(inbox.code).toBe(0);
    expect(w.db((s) => s.getMessage(row)?.acked_at)).toBeNull();
    w.db((s) => s.clearInbox(["em", EM], []));
    expect(w.db((s) => s.getMessage(row)?.acked_at)).toBeNull();
    w.db((s) => s.appendEvent("message.pointer-pushed", { message: row }));
    expect(w.db((s) => s.pointers(["em", EM]).map((p) => p.message))).toContain(row);
    const before = w.clock.now();
    expect(w.db((s) => s.hasAckSince(["em", EM], before))).toBe(false);
    const acked = await w.run("ack", String(row));
    expect(acked.code).toBe(0);
    expect(w.db((s) => s.getMessage(row)?.acked_at)).not.toBeNull();
    expect(w.db((s) => s.hasAckSince(["em", EM], before))).toBe(true);
    expect(w.pending(["em", EM])).not.toContain(row);
  });

  test("an owner ask keeps its owner semantics: --as-owner answers it, the default still runs", async () => {
    const w = world();
    await w.poll();
    const ask = w.db((s) =>
      s.addMessage({ kind: "session-ask", type: "ask", from: TL, to: "owner", text: "Release?" }),
    );
    expect(w.pending(["em", EM])).toContain(ask);
    const answered = await w.run("answer", String(ask), "yes", "--as-owner");
    expect(answered.code).toBe(0);
    expect(w.db((s) => s.hasReply(ask))).toBe(true);
    expect(w.pending(["em", EM])).not.toContain(ask);
    const late = w.db((s) =>
      s.addMessage({
        kind: "session-ask",
        type: "ask",
        from: TL,
        to: "owner",
        text: "Delete the cache?",
        owner_default: { text: "keep it", timeout_ms: HOUR },
      }),
    );
    w.clock.advance(2 * HOUR);
    expect(w.db((s) => s.resolveOwnerAsksByDefault())).toEqual([late]);
  });

  test("the first pass starts EM reads once with one backlog row; a transport is then ignored", async () => {
    const w = world();
    w.db((s) => s.appendEvent("owner.push-start", { message: 0 }));
    const rows: number[] = [];
    for (let i = 0; i < 30; i++) rows.push(w.owner("poll", `BLOCKED: old ${i}`));
    for (const id of rows.slice(0, 12)) w.db((s) => s.appendEvent("owner.push", { message: id }));
    await w.poll();
    await w.poll();
    await w.poll();
    const starts = w.db((s) =>
      s.eventsOfKind("owner.push-start").filter((e) => e.data.via === "em"),
    );
    expect(starts).toHaveLength(1);
    const backlog = w.db((s) => s.pendingMessages(["em", EM]));
    expect(backlog).toHaveLength(1);
    expect(backlog[0]?.text).toContain(
      `backlog: 30 earlier messages to the owner are unacknowledged (ids ${rows[0]} to ${rows[29]}); 18 of them were never pushed.`,
    );
    expect(backlog[0]?.text.split("\n").filter((l) => /^\d+: BLOCKED/.test(l))).toHaveLength(10);
    // A transport set later sends nothing and reads nothing: the EM keeps the owner rows.
    const unread = w.owner("poll", "BLOCKED: after");
    const withTransport = await w.poll(true);
    expect(withTransport.sent).toEqual([]);
    expect(withTransport.warned).toEqual(["owner push: the EM reads owner; transport ignored"]);
    expect(w.pending(["em", EM])).toContain(unread);
    // A later start (an HTTP one) does not move the EM's cutoff.
    const cutoff = w.db((s) => s.emReadsOwnerAfter());
    expect(cutoff).toBe(rows.at(-1) ?? -1);
    w.db((s) => s.appendEvent("owner.push-start", { message: unread + 100 }));
    w.db((s) => s.appendEvent("owner.push-start", { message: unread + 200, via: "em" }));
    expect(w.db((s) => s.emReadsOwnerAfter())).toBe(cutoff);
    await w.poll();
    expect(
      w.db((s) => s.eventsOfKind("owner.push-start").filter((e) => e.data.via === "em")),
    ).toHaveLength(2);
    // The reply stage reads nothing either.
    let received = 0;
    await w.db((store) =>
      readOwnerReplies({
        store,
        clock: w.clock,
        config: { owner_push: { transport_url: "http://owner.test" } },
        env: {},
        transport: {
          send: async () => ok(undefined),
          receive: async () => {
            received++;
            return ok({ replies: [], next: null });
          },
        },
        lockDir: join(w.home, ".devd", "locks"),
        warn: () => {},
      }),
    );
    expect(received).toBe(0);
  });

  test("devd inbox shows the note; PushNotification for BLOCKED and asks outside quiet hours", async () => {
    const w = world();
    await w.poll();
    const blocked = w.owner("poll", "BLOCKED: disk low");
    const summary = w.owner(TL, "SUMMARY: landed A-1");
    const ask = w.db((s) =>
      s.addMessage({
        kind: "session-ask",
        type: "ask",
        from: TL,
        to: "owner",
        text: "Spend 20 USD?",
      }),
    );
    const { out } = await w.run("inbox");
    const line = (id: number) => out.split("\n").find((l) => l.startsWith(`${id} `)) ?? "";
    expect(line(blocked)).toContain(
      "-> owner [for the owner: devd has no owner channel; write this text in your reply; call PushNotification with its first line]",
    );
    expect(line(summary)).toContain(
      "[for the owner: devd has no owner channel; write this text in your reply]",
    );
    expect(line(summary)).not.toContain("PushNotification");
    expect(line(ask)).toContain("call PushNotification");
    expect(line(ask)).toContain(`relay the owner's answer with devd answer ${ask} --as-owner`);
    const history = await w.run("messages", "owner");
    expect(history.out).toContain("BLOCKED: disk low");
    expect(history.out).not.toContain("[for the owner");
  });

  test("an empty backlog stores no backlog row", async () => {
    const w = world();
    await w.poll();
    expect(w.db((s) => s.emReadsOwnerAfter())).toBe(0);
    expect(w.pending(["em", EM])).toEqual([]);
  });

  test("the EM eval cases show the inbox lines devd inbox prints", async () => {
    const w = world();
    await w.poll();
    for (const name of ["owner-inbox-blocked", "owner-inbox-own-ask"]) {
      const file = new URL(`../../../evals/em/cases/${name}.json`, import.meta.url);
      const c = TlCase.parse(JSON.parse(readFileSync(file, "utf8")));
      const shown = c.replies.find((r) => r.prefix[0] === "inbox")?.results[0]?.output ?? "";
      const [, caseId, type, from, text] =
        /^(\d+) {2}(\w+) {2}(\S+) -> owner \[[^\]]*\] {2}(.*)$/.exec(shown) ?? [];
      const id = w.db((s) =>
        s.addMessage({
          kind: type === "ask" ? "session-ask" : "session-tell",
          type: type === "ask" ? "ask" : "message",
          // The EM's own message is never in its inbox, so the case is sent from another session.
          from: from === "em" ? OTHER : (from ?? ""),
          to: "owner",
          text: text ?? "",
        }),
      );
      const { out } = await w.run("inbox");
      const line = out.split("\n").find((l) => l.startsWith(`${id} `)) ?? "";
      const asCase = `${caseId} ${line.slice(String(id).length + 1)}`.replace(
        `devd answer ${id} `,
        `devd answer ${caseId} `,
      );
      expect(asCase).toBe(shown.replace(" em -> owner", ` ${OTHER} -> owner`));
      w.db((s) => s.ackMessages([id], ["em", EM]));
    }
  });

  test("in quiet hours the note asks for no PushNotification, except URGENT", async () => {
    const w = world({ quiet: true });
    await w.poll();
    const lookalike = w.owner("poll", "URGENTLY wanted: a summary");
    expect(
      (await w.run("inbox")).out.split("\n").find((l) => l.startsWith(`${lookalike} `)),
    ).not.toContain("PushNotification");
    const blocked = w.owner("poll", "BLOCKED: disk low");
    const urgent = w.owner(TL, "URGENT: all work stopped", { class: "URGENT" });
    const { out } = await w.run("inbox");
    const line = (id: number) => out.split("\n").find((l) => l.startsWith(`${id} `)) ?? "";
    expect(line(blocked)).toContain("[for the owner:");
    expect(line(blocked)).not.toContain("PushNotification");
    expect(line(urgent)).toContain("call PushNotification");
  });
});
