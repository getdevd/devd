import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { pushOwnerMessages } from "../../../src/poll/owner-push.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { sendOnly } from "../../helpers/send-only-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const session = (id: string, name: string, role: NewSession["role"]): NewSession => ({
  session_id: id,
  name,
  role,
  card_id: role === "engineer" ? "A-1" : null,
  project: "p1",
  machine: "hq",
  runtime: "fake",
  handle: id,
  cwd: "/w",
  status: "running",
  started_at: 1,
});

const EM = "00000000-0000-4000-8000-0000000000e1";
const TL = "00000000-0000-4000-8000-0000000000a1";
const ENG = "00000000-0000-4000-8000-0000000000b1";
const ODD = "00000000-0000-4000-8000-0000000000c1";

/** A store with an EM, a TL, an Engineer and a groomer session, and `devd <argv>` run through main. */
function setup() {
  const clock = new FakeClock(5_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "m",
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "MOX",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
    }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.useScope({ connections: { c: { kind: "linear", workspace: "w", team: "MOX" } } });
  store.insertSession(session(EM, "em", "em"));
  store.insertSession(session(TL, "tl:p1", "tl"));
  store.insertSession(session(ENG, "eng:A-1", "engineer"));
  store.insertSession(session(ODD, "groomer:p1", "groomer"));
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
  async function cli(rawArgv: readonly string[], env: Record<string, string> = {}) {
    // An EM tell to the owner must carry an owner kind; these tests are about the push rules.
    const argv =
      rawArgv[0] === "tell" && rawArgv[1] === "owner" && !rawArgv.includes("--kind")
        ? [...rawArgv, "--kind", "owner-finding"]
        : rawArgv;
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...env },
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
  return { store, cli, dbPath: join(home, ".devd", "devd.db") };
}

/** The reason the store gives a push, or "sent". */
function verdict(
  t: ReturnType<typeof setup>,
  text: string,
  o: { from?: string; kind?: string } = {},
): string {
  const res = t.store.pushToOwner({
    kind: "session-tell",
    type: "message",
    from: o.from ?? EM,
    text,
    push_kind: o.kind,
  });
  return res.ok ? "sent" : res.reason;
}

const x = (n: number, prefix = "BLOCKED ") => prefix + "x".repeat(n - prefix.length);

describe("the tag rule", () => {
  test.each([
    ["BLOCKED", "sent"],
    ["RELEASE: x", "sent"],
    ["SUMMARY x", "sent"],
    ["FYI", "untagged"],
    ["BLOCKEDNESS", "untagged"],
    ["", "untagged"],
    ["hello\nBLOCKED", "untagged"],
  ])("line 1 %p gives %p", (text, want) => {
    expect(verdict(setup(), text)).toBe(want);
  });
});

describe("the class rule", () => {
  const withClass = (t: ReturnType<typeof setup>, cls: string, from: string) => {
    const res = t.store.pushToOwner({
      kind: "session-tell",
      type: "message",
      from,
      text: "x",
      class: cls,
    });
    return res.ok ? "sent" : res.reason;
  };

  test("URGENT is stored from an EM session and refused from the TL and poll", () => {
    const t = setup();
    expect(withClass(t, "URGENT", EM)).toBe("sent");
    expect(withClass(t, "URGENT", "tl:p1")).toBe("role");
    expect(withClass(t, "URGENT", "poll")).toBe("untagged");
    expect(withClass(t, "URGENT", "tick")).toBe("untagged");
    expect(t.store.messagesOf(["owner"])).toHaveLength(1);
    expect(t.store.refusedPushes().map((r) => r.reason)).toEqual(["role", "untagged", "untagged"]);
  });

  test("FYI is untagged; BLOCKED, RELEASE and SUMMARY are sent whatever the text", () => {
    const t = setup();
    expect(withClass(t, "FYI", EM)).toBe("untagged");
    for (const cls of ["BLOCKED", "RELEASE", "SUMMARY"]) expect(withClass(t, cls, EM)).toBe("sent");
  });
});

describe("the length rule", () => {
  test("400 characters are sent and 401 are refused", () => {
    const t = setup();
    expect(verdict(t, x(400))).toBe("sent");
    expect(verdict(t, x(401))).toBe("too-long");
  });
});

describe("the bare id rule", () => {
  test.each([
    ["BLOCKED\nMOX-1234", "bare-id"],
    ["BLOCKED\nMOX-1234.", "bare-id"],
    ["BLOCKED\n(MOX-1234) done now", "bare-id"],
    ["BLOCKED\nMOX-1234 was fixed in the sweep", "sent"],
    ["BLOCKED\nMOX-1234 was fixed in the sweep\nMOX-5678", "bare-id"],
    ["BLOCKED\nfixed MOX-1234 now", "bare-id"],
    ["BLOCKED\nfixed MOX-1234 in the sweep", "sent"],
    ["BLOCKED\nfix MOX-1234 in sweep", "sent"],
    ["BLOCKED\nxMOX-1234", "sent"],
    ["BLOCKED\nMOX-1234 MOX-5678 done now", "bare-id"],
    ["BLOCKED\nMOX-1234 MOX-5678 fixed in sweep", "sent"],
    ["BLOCKED MOX-1", "bare-id"],
  ])("%p gives %p", (text, want) => {
    expect(verdict(setup(), text)).toBe(want);
  });
});

describe("the message number rule", () => {
  test.each([
    ["BLOCKED\nmessage 4500", "message-number"],
    ["BLOCKED\nMSG 4500", "message-number"],
    ["BLOCKED\n#4500", "message-number"],
    ["BLOCKED\nthe word message alone", "sent"],
    ["BLOCKED\nsubmessage 4500", "sent"],
    ["BLOCKED\nmessage 4500abc", "sent"],
    ["BLOCKED\nabc#4500", "sent"],
    ["BLOCKED\nmessage 4500.", "message-number"],
    ["BLOCKED\n(#4500)", "message-number"],
  ])("%p gives %p", (text, want) => {
    expect(verdict(setup(), text)).toBe(want);
  });
});

describe("the role rule", () => {
  test("only the EM is sent; the TL, an Engineer, an unknown role and no session are refused", () => {
    const t = setup();
    expect(verdict(t, "BLOCKED", { from: EM })).toBe("sent");
    expect(verdict(t, "BLOCKED", { from: "em" })).toBe("sent");
    for (const from of [TL, "tl:p1", ENG, ODD, "nobody"])
      expect(verdict(t, "BLOCKED", { from })).toBe("role");
  });

  test("devd's own senders skip only the role rule", () => {
    const t = setup();
    expect(verdict(t, "BLOCKED", { from: "poll" })).toBe("sent");
    expect(verdict(t, "FYI", { from: "tick" })).toBe("untagged");
  });
});

describe("the internal senders", () => {
  test.each(["poll", "tick", "owner"])("%s skips the role rule only", (from) => {
    const t = setup();
    expect(verdict(t, "BLOCKED", { from })).toBe("sent");
    expect(verdict(t, "BLOCKED", { from, kind: "hand-fix" })).toBe("kind");
    expect(verdict(t, "FYI", { from })).toBe("untagged");
    expect(verdict(t, x(401), { from })).toBe("too-long");
    expect(verdict(t, "BLOCKED\nMOX-1", { from })).toBe("bare-id");
    expect(verdict(t, "BLOCKED\n#12", { from })).toBe("message-number");
  });

  test("a tick tell keeps a valid BLOCKED tag and gets one otherwise", async () => {
    const mod = await import("../../../src/cli/tick.ts");
    expect(mod.tagOwnerTell).toBeDefined();
    const text = (t: string) => mod.tagOwnerTell(["tell", "owner", t])[2];
    expect(text("BLOCKED")).toBe("BLOCKED");
    expect(text("BLOCKED: x")).toBe("BLOCKED: x");
    expect(text("BLOCKED x\nmore")).toBe("BLOCKED x\nmore");
    expect(text("BLOCKEDNESS")).toBe("BLOCKED: BLOCKEDNESS");
    expect(text("x")).toBe("BLOCKED: x");
    expect(mod.tagOwnerTell(["tell", "em", "x"])[2]).toBe("x");
  });

  test("a tick line of 395 characters is too long once tagged, with one row and no send", async () => {
    const t = setup();
    const mod = await import("../../../src/cli/tick.ts");
    expect(mod.tagOwnerTell).toBeDefined();
    const [, , tagged] = mod.tagOwnerTell(["tell", "owner", "x".repeat(395)]);
    expect(tagged?.length).toBe(404);
    expect(verdict(t, tagged ?? "", { from: "tick" })).toBe("too-long");
    expect(t.store.refusedPushes()).toHaveLength(1);
    expect(t.store.messagesOf(["owner"])).toEqual([]);
  });
});

describe("the kind rule", () => {
  test.each(["spec-pass", "card-filed", "hand-fix", "tick-error"])("%s is refused", (kind) => {
    expect(verdict(setup(), "BLOCKED", { kind })).toBe("kind");
  });

  test("another kind and no kind are sent", () => {
    const t = setup();
    expect(verdict(t, "BLOCKED", { kind: "other" })).toBe("sent");
    expect(verdict(t, "BLOCKED")).toBe("sent");
  });
});

describe("precedence", () => {
  test.each([
    ["role over kind", "BLOCKED", { from: TL, kind: "hand-fix" }, "role"],
    ["kind over untagged", "FYI", { kind: "hand-fix" }, "kind"],
    ["untagged over too-long", x(401, "FYI "), {}, "untagged"],
    ["too-long over bare-id", `${x(401)}\nMOX-1`, {}, "too-long"],
    ["bare-id over message-number", "BLOCKED\nMOX-1\n#12", {}, "bare-id"],
  ])("%s", (_name, text, o, want) => {
    expect(verdict(setup(), text, o)).toBe(want);
  });
});

describe("a refused push", () => {
  test("gives the sender the reason and a non-zero exit, sends nothing, and is listed", async () => {
    const t = setup();
    const asEm = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: EM };
    const r = await t.cli(["tell", "owner", "FYI", "--kind", "owner-finding"], asEm);
    expect([r.code, r.out]).toEqual([1, "refused untagged\n"]);
    expect(t.store.messagesOf(["owner"])).toEqual([]);
    const rows = t.store.refusedPushes();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      id: 1,
      at: 5_000,
      sender: EM,
      kind: "owner-finding",
      reason: "untagged",
      text: "FYI",
    });
    const listed = await t.cli(["messages", "--refused"]);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain(`${EM} -> owner  owner-finding  untagged  FYI`);
    const json = await t.cli(["messages", "--refused", "--json"]);
    expect(JSON.parse(json.out).refused_pushes).toEqual(rows);
  });

  test("the rules see the text as typed, not trimmed", async () => {
    const t = setup();
    expect(typeof t.store.refusedPushes).toBe("function");
    const r = await t.cli(["tell", "owner", "  BLOCKED x"], {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: EM,
    });
    expect([r.code, r.out]).toEqual([1, "refused untagged\n"]);
    expect(t.store.refusedPushes().map((p) => p.text)).toEqual(["  BLOCKED x"]);
  });

  test("a failed refusal write sends nothing, is retryable, and the retry stores one row", async () => {
    const t = setup();
    expect(typeof t.store.refusedPushes).toBe("function");
    const asEm = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: EM };
    const db = new Database(t.dbPath);
    db.run(
      "CREATE TRIGGER fail_refused BEFORE INSERT ON refused_pushes BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    const failed = await t.cli(["tell", "owner", "hi"], asEm);
    expect(failed.code).toBe(75);
    expect(failed.err).toContain("retry");
    expect(t.store.refusedPushes()).toEqual([]);
    expect(t.store.messagesOf(["owner"])).toEqual([]);
    db.run("DROP TRIGGER fail_refused");
    db.close();
    expect((await t.cli(["tell", "owner", "hi"], asEm)).out).toBe("refused untagged\n");
    expect(t.store.refusedPushes()).toHaveLength(1);
  });

  test("an allowed push is queued and the kind is kept", async () => {
    const t = setup();
    const r = await t.cli(["tell", "owner", "BLOCKED: x", "--kind", "owner-finding"], {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: EM,
    });
    expect([r.code, r.out]).toEqual([0, "queued 1\n"]);
    expect(t.store.refusedPushes()).toEqual([]);
    expect(t.store.eventsOfKind("owner.push-class").map((e) => e.data.push_kind)).toEqual([
      "owner-finding",
    ]);
  });
});

describe("the Telegram sender applies the same rules", () => {
  test("a stored row is sent, or refused once and acked", async () => {
    const t = setup();
    const dir = tempDir();
    const file = join(dir, "push.json");
    writeFileSync(file, JSON.stringify({ token: "t", chat_id: "c" }));
    mkdirSync(join(dir, "locks"));
    const sent: string[] = [];
    const call = () =>
      pushOwnerMessages({
        store: t.store,
        clock: new FakeClock(6_000),
        config: {
          owner_push: { transport_url: "http://owner.test" },
          em: { quiet_start: "10:00", quiet_end: "10:00" },
        },
        env: {},
        transport: sendOnly(async ({ text }) => {
          sent.push(text);
          return ok(1);
        }),
        lockDir: join(dir, "locks"),
        warn: () => {},
      });
    await call();
    const add = (from: string, text: string, kind?: string) =>
      t.store.addMessage({
        kind: "session-tell",
        type: "message",
        from,
        to: "owner",
        text,
        push_kind: kind,
      });
    add(ENG, "BLOCKED: from an Engineer");
    add(EM, "BLOCKED: kind", "tick-error");
    add(EM, "BLOCKED: ok");
    add("nobody", "BLOCKED: no role");
    await call();
    expect(sent).toEqual(["BLOCKED: ok"]);
    expect(t.store.refusedPushes().map((r) => [r.sender, r.kind, r.reason])).toEqual([
      [ENG, null, "role"],
      [EM, "tick-error", "kind"],
      ["nobody", null, "role"],
    ]);
    await call();
    expect(t.store.refusedPushes()).toHaveLength(3);
    expect(sent).toHaveLength(1);
  });
});

describe("the class on the command line, in quiet hours", () => {
  test("an EM tell with --class URGENT is pushed at 00:00 UTC; SUMMARY is stored and held", async () => {
    const t = setup();
    const dir = tempDir();
    const file = join(dir, "push.json");
    writeFileSync(file, JSON.stringify({ token: "t", chat_id: "c" }));
    mkdirSync(join(dir, "locks"));
    const sent: string[] = [];
    const call = () =>
      pushOwnerMessages({
        store: t.store,
        clock: new FakeClock(6_000),
        config: { owner_push: { transport_url: "http://owner.test" } },
        env: {},
        transport: sendOnly(async ({ text }) => {
          sent.push(text);
          return ok(1);
        }),
        lockDir: join(dir, "locks"),
        warn: () => {},
      });
    await call();
    const asEm = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: EM };
    expect((await t.cli(["tell", "owner", "--class", "URGENT", "x"], asEm)).code).toBe(0);
    expect((await t.cli(["tell", "owner", "--class", "SUMMARY", "y"], asEm)).code).toBe(0);
    expect(t.store.messagesOf(["owner"])).toHaveLength(2);
    await call();
    expect(sent).toEqual(["x"]);
  });
});

describe("the pane frame, escalation and spec cap notice rules", () => {
  const asEm = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: EM };
  const tagged = (text: string) => (text.startsWith("BLOCKED\n") ? text : `BLOCKED\n${text}`);
  const FIX: Record<"pane-frame" | "escalation" | "spec-cap-notice", string> = {
    "pane-frame": "remove the pane text and state the one fact or question in plain words",
    escalation: "send the original ask once, not the escalation chain",
    "spec-cap-notice": "spec review cap raises go to the EM, not the owner",
  };
  const entries: [string, (text: string) => string[]][] = [
    ["tell owner", (text) => ["tell", "owner", text]],
    [
      "ask owner --class goal",
      (text) => ["ask", "owner", text, "--class", "goal", "--default", "skip"],
    ],
  ];

  test.each(entries)("pane frames are refused through %s", async (_n, argv) => {
    const t = setup();
    const base = "BLOCKED\nMOX-1234 Release card: one question";
    expect((await t.cli(argv(base), asEm)).code).toBe(0);
    for (const extra of ["────", "┌──┐", "──── ❯ run"]) {
      const r = await t.cli(argv(`${base}\n${extra}`), asEm);
      expect([r.code, r.out]).toEqual([1, "refused pane-frame\n"]);
      expect(r.err).toContain(FIX["pane-frame"]);
    }
  });

  test.each(entries)("plain text is accepted through %s", async (_n, argv) => {
    const t = setup();
    for (const text of ["a - b > c", "a ─── b", "a ─ b"])
      expect((await t.cli(argv(tagged(text)), asEm)).code).toBe(0);
  });

  test.each(entries)("escalation lines are refused through %s", async (_n, argv) => {
    const t = setup();
    for (const text of [
      "Escalated From Ask 7, unanswered: x",
      "ESCALATED FROM ASK 7",
      "escalated from ask 7",
    ]) {
      const r = await t.cli(argv(tagged(text)), asEm);
      expect([r.code, r.out]).toEqual([1, "refused escalation\n"]);
      expect(r.err).toContain(FIX.escalation);
    }
    for (const text of ["escalated", "from ask"])
      expect((await t.cli(argv(tagged(text)), asEm)).code).toBe(0);
  });

  test("63 spec cap notices are refused for the owner and stored for the EM", async () => {
    const t = setup();
    const texts = Array.from(
      { length: 63 },
      (_v, i) => `BLOCKED\nSpec review MOX-${i + 1} reached its 3 review rounds`,
    );
    for (const [, argv] of entries)
      for (const text of texts) {
        const r = await t.cli(argv(text), asEm);
        expect([r.code, r.out]).toEqual([1, "refused spec-cap-notice\n"]);
      }
    expect(t.store.messagesOf(["owner"])).toHaveLength(0);
    for (const text of texts) expect((await t.cli(["tell", "em", text], asEm)).code).toBe(0);
    expect(t.store.messagesOf(["em"])).toHaveLength(63);
  });

  test("spec cap notice edges", async () => {
    const t = setup();
    const r = await t.cli(
      ["tell", "owner", tagged("SPEC REVIEW MOX-1 REACHED ITS 3 REVIEW ROUNDS")],
      asEm,
    );
    expect(r.out).toBe("refused spec-cap-notice\n");
    for (const text of [
      "BLOCKED\nSpec review MOX-1 passed",
      "BLOCKED\nMOX-1 reached its 3 review rounds",
      "BLOCKED\nSpec review MOX-1 reached its review rounds",
    ])
      expect((await t.cli(["tell", "owner", text], asEm)).code).toBe(0);
  });

  test("each new refusal is stored and listed", async () => {
    const t = setup();
    for (const text of [
      "BLOCKED\n────",
      "BLOCKED\nescalated from ask 7",
      "BLOCKED\nSpec review MOX-1 reached its 3 review rounds",
    ])
      await t.cli(["tell", "owner", text], asEm);
    const json = await t.cli(["messages", "--refused", "--json"]);
    expect(JSON.parse(json.out).refused_pushes.map((p: { reason: string }) => p.reason)).toEqual([
      "pane-frame",
      "escalation",
      "spec-cap-notice",
    ]);
  });
});
