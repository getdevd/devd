import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID1 = "00000000-0000-4000-8000-000000000001";
const EM1 = "00000000-0000-4000-8000-0000000000e1";

const session: NewSession = {
  session_id: ID1,
  name: "eng:A-1",
  role: "engineer",
  card_id: "A-1",
  project: "p1",
  machine: "hq",
  runtime: "fake",
  handle: ID1,
  cwd: "/w",
  status: "running",
  started_at: 1,
};

/** A store with one Engineer session, and `devd <argv>` run through main from a session or the owner. */
function setup() {
  const clock = new FakeClock(5_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession(session);
  store.insertSession({ ...session, session_id: EM1, name: "em", role: "em", card_id: null });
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
  async function cli(argv: readonly string[], env: Record<string, string> = {}) {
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
  return { store, cli, home };
}

const asEm = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: EM1 };
const asEngineer = {
  DEVD_SESSION_SECRET: "test-secret",
  DEVD_SESSION_ID: ID1,
  DEVD_ROLE: "engineer",
  DEVD_CARD: "A-1",
};

describe("devd answer", () => {
  test("stores a message that replies to the ask, and the asker's inbox shows re <ask-id>", async () => {
    const t = setup();
    const ask = t.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: ID1,
      to: "owner",
      text: "which colour?",
    });
    const res = await t.cli(["answer", String(ask), "blue"]);
    expect(res.code).toBe(0);
    const reply = t.store.messagesOf([ID1]).find((m) => m.reply_to !== null);
    expect(reply).toMatchObject({
      type: "message",
      from_addr: "owner",
      to_addr: ID1,
      reply_to: ask,
      text: "blue",
    });
    const inbox = await t.cli(["inbox"], asEngineer);
    expect(inbox.code).toBe(0);
    expect(inbox.out).toContain(`${reply?.id}  message re ${ask}  owner  blue`);
  });

  test("a second answer exits 0; a non-ask and an unknown id exit 1 and store nothing", async () => {
    const t = setup();
    const ask = t.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: ID1,
      to: "owner",
      text: "q",
    });
    const note = t.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: ID1,
      to: "owner",
      text: "fyi",
    });
    expect((await t.cli(["answer", String(ask), "a"])).code).toBe(0);
    expect((await t.cli(["answer", String(ask), "b"])).code).toBe(0);
    const before = t.store.messagesOf([ID1, "owner"]).length;
    for (const id of [note, 999]) {
      expect((await t.cli(["answer", String(id), "b"])).code).toBe(1);
    }
    expect(t.store.messagesOf([ID1, "owner"])).toHaveLength(before);
  });

  test("tell stores a message and ask stores an ask", async () => {
    const t = setup();
    expect(
      (await t.cli(["tell", "owner", "BLOCKED x", "--kind", "owner-finding"], asEm)).code,
    ).toBe(0);
    expect(
      (await t.cli(["ask", "owner", "BLOCKED q", "--class", "goal", "--default", "skip"], asEm))
        .code,
    ).toBe(0);
    const types = t.store.messagesOf(["owner"]).map((m) => [m.type, m.text]);
    expect(types).toEqual([
      ["message", "BLOCKED x"],
      ["ask", "BLOCKED q"],
    ]);
  });

  describe("--as-owner", () => {
    const TEXT = 'yes, do it: "now" $HOME';
    const asTl = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: ID1, DEVD_ROLE: "tl" };

    test("the em stores one reply from owner with reply_to, and the asker sees it once", async () => {
      const t = setup();
      const ask = t.store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: ID1,
        to: "owner",
        text: "q",
      });
      const res = await t.cli(["answer", String(ask), "--as-owner", TEXT], asEm);
      expect(res.code).toBe(0);
      const replies = t.store.messagesOf([ID1]).filter((m) => m.reply_to !== null);
      expect(replies).toHaveLength(1);
      expect(replies[0]).toMatchObject({ from_addr: "owner", reply_to: ask, text: TEXT });
      const inbox = await t.cli(["inbox"], asEngineer);
      expect(inbox.out.split(` message re ${ask} `).length - 1).toBe(1);
    });

    test("a caller other than em is refused and stores nothing", async () => {
      const t = setup();
      const ask = t.store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: ID1,
        to: "owner",
        text: "q",
      });
      const res = await t.cli(["answer", String(ask), "--as-owner", "x"], asTl);
      expect(res.code).not.toBe(0);
      expect(t.store.messagesOf([ID1]).filter((m) => m.reply_to !== null)).toHaveLength(0);
    });

    test("a non-ask and a second reply are refused and store nothing new", async () => {
      const t = setup();
      const ask = t.store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: ID1,
        to: "owner",
        text: "q",
      });
      const note = t.store.addMessage({
        kind: "session-tell",
        type: "message",
        from: ID1,
        to: "owner",
        text: "fyi",
      });
      expect((await t.cli(["answer", String(ask), "--as-owner", "a"], asEm)).code).toBe(0);
      const before = t.store.messagesOf([ID1, "owner"]).length;
      expect((await t.cli(["answer", String(ask), "--as-owner", "b"], asEm)).code).not.toBe(0);
      expect((await t.cli(["answer", String(note), "--as-owner", "b"], asEm)).code).not.toBe(0);
      const other = t.store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: ID1,
        to: EM1,
        text: "q2",
      });
      const total = t.store.messagesOf([ID1, "owner", EM1]).length;
      expect((await t.cli(["answer", String(other), "--as-owner", "b"], asEm)).code).not.toBe(0);
      expect(t.store.messagesOf([ID1, "owner", EM1])).toHaveLength(total);
      expect(t.store.messagesOf([ID1, "owner"]).length).toBe(before + 1);
    });
  });
});
