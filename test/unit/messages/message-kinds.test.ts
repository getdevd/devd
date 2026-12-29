/** Every message that devd's own code sends has a kind from one list; `devd metrics messages` counts them. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "@typescript/typescript6";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MESSAGE_KINDS } from "../../../src/core/message-kinds.ts";
import { type NewMessage, type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import type { TickCtx } from "../../../src/tick/pass.ts";
import { tellEm } from "../../../src/tick/tell-em.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { kindsOfType, srcProgram, targetName } from "../../helpers/send-scan.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(path: string, clock = new FakeClock(1_000)): Store {
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

describe("the stored kind", () => {
  test("a store made before the column reads as before; new rows hold a kind or none; a bad kind is refused", () => {
    const path = join(tempDir(), "devd.db");
    const first = open(path);
    const old = first.addMessage({
      kind: "session-tell",
      type: "message",
      from: "poll",
      to: "em",
      text: "old row",
    });
    first.close();
    // Rewind to the schema before this card: no kind column, version 111.
    const db = new Database(path);
    db.run("ALTER TABLE messages DROP COLUMN message_kind");
    db.run("PRAGMA user_version = 111");
    db.close();

    const store = open(path);
    const before = store.getMessage(old);
    expect(before?.text).toBe("old row");
    expect(before && "message_kind" in before).toBe(false);

    const kinded = store.addDevdMessage({
      type: "message",
      from: "tick",
      to: "em",
      text: "with kind",
      kind: "digest-due",
    });
    const plain = store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "em",
      text: "no kind",
    });
    expect(store.getMessage(kinded)?.message_kind).toBe("digest-due");
    expect(store.getMessage(plain)?.message_kind).toBe("owner-line");
    expect(store.getMessage(old)).toEqual(before);

    const max = store.maxMessageId();
    expect(() =>
      store.addDevdMessage({
        type: "message",
        from: "tick",
        to: "em",
        text: "x",
        // @ts-expect-error a kind outside the list does not compile
        kind: "nope",
      }),
    ).toThrow();
    expect(store.maxMessageId()).toBe(max);
    store.close();
  });

  test("a preflight-died notice is accepted, stored and read back with its kind", () => {
    const store = open(join(tempDir(), "devd.db"));
    const id = store.addDevdMessage({
      type: "message",
      from: "tick",
      to: "tl:devd",
      text: "preflight died",
      kind: "preflight-died",
    });
    expect(store.getMessage(id)?.message_kind).toBe("preflight-died");
    store.close();
  });
});

/** Calls that never run: `@ts-expect-error` fails the type check if one of them compiles. */
export function sendsWithNoKindDoNotCompile(store: Store, ctx: TickCtx): void {
  const m: NewMessage = { type: "message", from: "tick", to: "em", text: "x" };
  const ev = { key: "k", card: "A-1" };
  // @ts-expect-error addDevdMessage needs a kind
  store.addDevdMessage(m);
  // @ts-expect-error sendOnce needs a kind in its message
  store.sendOnce("e", ev, { type: "message", to: "em", text: "x" });
  // @ts-expect-error addMessageWithEvent needs a kind in its message
  store.addMessageWithEvent(m, { kind: "e", data: {} });
  // @ts-expect-error supersedeDigest needs a kind
  store.supersedeDigest("em", "p:", "p: x");
  // @ts-expect-error the tick's tell needs a kind
  ctx.tell(["tell", "em", "x"]);
  // @ts-expect-error the tick's tell needs a kind after before and sendAs
  ctx.tell(["tell", "em", "x"], undefined, undefined);
  const { tell } = ctx;
  // @ts-expect-error a destructured tell needs a kind too
  tell(["tell", "em", "x"], undefined, undefined);
  // @ts-expect-error tellEm, the wrapper of the tick's notices, needs a kind
  tellEm(ctx, "p", "A-1", "x");
}

const SRC = join(REPO_ROOT, "src");

const KINDS: readonly string[] = MESSAGE_KINDS;

const program = srcProgram();
const checker = program.getTypeChecker();

type Call = { file: string; target: string; node: ts.CallExpression };

function callsOfFile(sf: ts.SourceFile): Call[] {
  const out: Call[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const target = targetName(checker, n);
      if (target !== null) out.push({ file: sf.fileName.slice(SRC.length + 1), target, node: n });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const srcFiles = program.getSourceFiles().filter((f) => f.fileName.startsWith(`${SRC}/`));

/** The calls of `addMessage`, which every send of a session or a person passes a session kind to. */
const ADD_MESSAGE_SITES: Readonly<Record<string, number>> = {
  // The handler of `devd tell` and `devd ask`: the plain send, the lead route and the owner note.
  "cli/messages.ts": 3,
  // The asks that `devd done` and `devd blocked` store for a model session: the verifier's "cannot check" ask (D7).
  "cli/done.ts": 2,
  // The owner's own text, relayed from a transport.
  // The digest of each audit loop, stored for the owner by the chief of staff loop.
  "poll/cos-loop.ts": 2,
  "poll/owner-reply.ts": 1,
  // The owner's words, passed to the sender of the request they close.
  "core/owner-need.ts": 1,
  // The answer a transport relays for the person who gave it.
  "poll/poll.ts": 1,
  // `addDevdMessage` passes the kind on, and `pushToOwner` stores a send to the owner with the kind it holds, if any.
  "core/store.ts": 4,
};

/** The functions that send a kind, by the name `targetName` gives: the store's and the tick's. */
const SENDS = new Set([
  "addDevdMessage",
  "sendOnce",
  "addMessageWithEvent",
  "supersedeDigest",
  "type:TellFn",
  "type:tell",
]);

/** True when the function a call runs has a parameter typed as a kind: a wrapper of a send. */
function takesKind(c: ts.CallExpression): boolean {
  const decl = checker.getResolvedSignature(c)?.declaration;
  return (
    decl?.parameters.some((p) => ts.isParameter(p) && p.type?.getText() === "MessageKind") === true
  );
}

/** The kinds that the arguments of a send name, and whether any argument holds a kind at all. */
function kindsAtSend(c: ts.CallExpression): Set<string> | null {
  let found: Set<string> | null = null;
  for (const arg of c.arguments) {
    const k = kindsOfType(checker, checker.getTypeAtLocation(arg));
    if (k === null) continue;
    found ??= new Set();
    // The whole list is a kind a wrapper passes on, and names no one kind.
    if (k.size < KINDS.length) for (const x of k) found.add(x);
  }
  return found;
}

describe("every send of devd's own code names a kind", () => {
  const calls = srcFiles.flatMap(callsOfFile);

  test("only the handler of a session's tell and ask, and the stores of a person's text, call addMessage, each with a kind", () => {
    const seen: Record<string, number> = {};
    const bare: string[] = [];
    for (const c of calls) {
      if (c.target !== "addMessage") continue;
      seen[c.file] = (seen[c.file] ?? 0) + 1;
      if (kindsAtSend(c.node) === null) bare.push(`${c.file}:${c.node.getStart()}`);
    }
    expect(seen).toEqual(ADD_MESSAGE_SITES);
    expect(bare).toEqual([]);
  });

  test("each call of a store send function or tick tell wrapper passes a kind from the list", () => {
    const sends = calls.filter((c) => SENDS.has(c.target) || takesKind(c.node));
    // Every function of the set is called, and by a resolved call, so a spelling cannot hide one.
    const called = new Set(sends.map((c) => c.target));
    expect([...SENDS].filter((n) => !called.has(n))).toEqual([]);
    const bad = sends
      .filter((c) => kindsAtSend(c.node) === null)
      .map((c) => `${c.file}:${c.target}`);
    expect(bad).toEqual([]);
  });

  test("every function of src that takes a kind takes it as a required parameter", () => {
    const optional: string[] = [];
    for (const sf of srcFiles) {
      const visit = (n: ts.Node) => {
        if (ts.isParameter(n) && n.type?.getText() === "MessageKind") {
          if (n.questionToken !== undefined || n.initializer !== undefined)
            optional.push(`${sf.fileName}:${n.getText()}`);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(optional).toEqual([]);
  });

  test("every message insert in the store is known: a send with a kind, or a person's text", () => {
    const inserts: string[] = [];
    for (const sf of srcFiles) {
      for (const m of sf.text.matchAll(/INSERT INTO messages\s*\(([^)]*)\)/g))
        inserts.push(`${sf.fileName.slice(SRC.length + 1)} ${/message_kind/.test(m[1] ?? "")}`);
    }
    // Every insert names the kind column: the one that stores an answer writes `session-answer`.
    expect(inserts.sort()).toEqual([
      "core/store.ts true",
      "core/store.ts true",
      "core/store.ts true",
      "core/store.ts true",
      "core/store.ts true",
    ]);
  });

  // Kinds whose send sites addressed two roles: one kind for each role now, the old name kept so
  // that stored rows still parse.
  const SPLIT_BASES = [
    "audit-ask-unanswered",
    "audit-blocked-no-ask",
    "audit-idle-slot",
    "audit-long-wait",
    "audit-owner-need-open",
    "audit-ready-no-engineer",
    "audit-retry-loop",
    "audit-stale-message",
    "audit-triage",
    "draft-refused",
    "hosts-refused",
    "level-down",
    "pointer-exhausted",
    "session-crash",
    "session-resume-cap",
    "session-resume-rate",
    "session-stuck",
    "spec-cap-notice",
    "tick-flag",
    "unread-after-wake",
    "verify-stalled",
    "wake-capped",
    "worktree-gone",
  ];

  test("every kind in the list is used at a place that holds a kind", () => {
    const used = new Set<string>();
    for (const c of calls) for (const k of kindsAtSend(c.node) ?? []) used.add(k);
    // A literal whose contextual type is the kind list: a table value, an argument of a wrapper.
    for (const sf of srcFiles) {
      if (sf.fileName.endsWith("core/message-kinds.ts")) continue;
      const visit = (n: ts.Node) => {
        if (ts.isStringLiteralLike(n) && KINDS.includes(n.text)) {
          const ctx = checker.getContextualType(n);
          if (ctx !== undefined && kindsOfType(checker, ctx) !== null) used.add(n.text);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    // Kinds whose producers now open a blocker and send nothing: kept so stored rows still parse.
    const retired = new Set([
      "tick-paused",
      "card-failed",
      "card-stale-in-progress",
      "card-unknown-blocker",
      "pmv-cannot-judge",
      "verifier-stuck",
      "groom-exit-em",
      ...SPLIT_BASES,
    ]);
    expect(MESSAGE_KINDS.filter((k) => !used.has(k) && !retired.has(k))).toEqual([]);
  });

  test("a kind is a short lower-case name with hyphens", () => {
    for (const k of MESSAGE_KINDS) expect(k).toMatch(/^[a-z]+(-[a-z0-9]+)*$/);
    expect(new Set(MESSAGE_KINDS).size).toBe(MESSAGE_KINDS.length);
  });
});

const EM = "00000000-0000-4000-8000-0000000000e1";
const TL = "00000000-0000-4000-8000-0000000000a1";
const SECRET = "kind-secret";

const base: NewSession = {
  session_id: EM,
  name: "em",
  role: "em",
  card_id: null,
  project: null,
  machine: "hq",
  runtime: "fake",
  handle: EM,
  cwd: "/w",
  status: "running",
  started_at: 1,
};

function cliWorld(config: Record<string, unknown> = {}) {
  const clock = new FakeClock(5_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", projects: { p1: { repo: "/p" } }, ...config }),
  );
  const store = open(join(home, ".devd", "devd.db"), clock);
  store.insertSession(base);
  store.insertSession({ ...base, session_id: TL, name: "tl:p1", role: "tl", project: "p1" });
  for (const id of [EM, TL]) store.setSessionSecretHash(id, hashSessionSecret(SECRET));
  async function cli(
    argv: readonly string[],
    env: Record<string, string> = {},
    extra: Partial<CliDeps> = {},
  ) {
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
      runner: () => {
        throw new Error("no runner");
      },
      codeHost: () => {
        throw new Error("no code host");
      },
      git: () => async () => ({ ok: true, value: { exitCode: 0, stdout: "", stderr: "" } }),
      readStdin: async () => "",
      noRecover: true,
      ...extra,
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  return { store, cli };
}

const asEm = { DEVD_SESSION_ID: EM, DEVD_SESSION_SECRET: SECRET };

describe("a record kind through the CLI", () => {
  test("a landed notice to the EM is stored read and quiet: not in the inbox, in the messages view", async () => {
    const t = cliWorld();
    const sent = await t.cli(["tell", "em", "A-1 landed"], {}, { messageKind: "card-landed" });
    expect(sent.code).toBe(0);
    expect(t.store.getMessage(1)).toMatchObject({ to_addr: "em", quiet: 1 });
    expect(t.store.getMessage(1)?.acked_at).not.toBeNull();
    const inbox = await t.cli(["inbox", "--json"], asEm);
    expect(JSON.parse(inbox.out).messages).toEqual([]);
    const view = await t.cli(["messages", EM, "--json"], asEm);
    expect(view.out).toContain("A-1 landed");
  });
});

describe("devd tell --message-kind", () => {
  test("--message-kind is a usage error for every caller and stores nothing", async () => {
    const t = cliWorld();
    for (const env of [asEm, { DEVD_SESSION_ID: "" }, {}]) {
      const res = await t.cli(["tell", "em", "x", "--message-kind", "digest-due"], env);
      expect(res.code).toBe(2);
      expect(res.err).toContain("message-kind");
    }
    const ask = await t.cli(["ask", "em", "x", "--message-kind", "digest-due"]);
    expect(ask.code).toBe(2);
    expect(t.store.maxMessageId()).toBe(0);
    // The same call with no option is stored, so the refusal is about the option.
    expect((await t.cli(["tell", "tl:p1", "hello"], asEm)).code).toBe(0);
    expect(t.store.getMessage(1)).toMatchObject({ from_addr: EM, text: "hello" });
    expect(t.store.getMessage(1)?.message_kind).toBe("session-tell");
  });

  test("the tick's own channel keeps the session caller and its routing, and stores the kind", async () => {
    const t = cliWorld();
    // A tick started from an EM session: its nested tell has that session as the caller.
    const res = await t.cli(["tell", "tl:p1", "notice"], asEm, { messageKind: "ready-low" });
    expect(res.code).toBe(0);
    expect(t.store.getMessage(t.store.maxMessageId())).toMatchObject({
      from_addr: EM,
      to_addr: "tl:p1",
      text: "notice",
      message_kind: "ready-low",
    });
    const sentAs = await t.cli(["tell", "tl:p1", "audit"], asEm, {
      messageKind: "audit-retry-loop-lead",
      sendAs: "devd",
    });
    expect(sentAs.code).toBe(0);
    expect(t.store.getMessage(t.store.maxMessageId())).toMatchObject({
      from_addr: "devd",
      message_kind: "audit-retry-loop-lead",
    });
  });

  test("a tell to the owner with a kind from the tick is stored with it", async () => {
    const t = cliWorld();
    const res = await t.cli(
      ["tell", "owner", "BLOCKED: tick cap"],
      {},
      { sendAs: "devd", messageKind: "tick-notice-cap" },
    );
    expect(res.code).toBe(0);
    expect(t.store.getMessage(t.store.maxMessageId())).toMatchObject({
      from_addr: "devd",
      to_addr: "em",
      message_kind: "tick-notice-cap",
    });
  });

  test("a message to the owner from an EM session keeps its push kind and is a session-tell", async () => {
    const t = cliWorld();
    const res = await t.cli(
      ["tell", "owner", "SUMMARY: shipped the card", "--class", "SUMMARY", "--kind", "digest"],
      asEm,
    );
    expect(res.code).toBe(0);
    const id = t.store.maxMessageId();
    const row = t.store.getMessage(id);
    expect(row).toMatchObject({ to_addr: "owner", from_addr: EM });
    expect(row?.message_kind).toBe("session-tell");
    const classed = t.store.eventsOfKind("owner.push-class").find((e) => e.data.message === id);
    expect(classed?.data.push_kind).toBe("digest");
  });
});
