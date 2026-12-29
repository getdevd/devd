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
const TL = "00000000-0000-4000-8000-0000000000a1";
/** A session id no session row has. */
const STRANGER = "00000000-0000-4000-8000-0000000000ff";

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

/** A store with an Engineer, a TL and the EM, and `devd <argv>` run through main from a session or the owner. */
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
  store.insertSession({ ...session, session_id: TL, name: "tl:p1", role: "tl", card_id: null });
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

const as = (id: string) => ({ DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: id });

/** The messages of the inbox fixture: an Engineer's ask to the TL, the EM's tell to the TL session, and more. */
function messages(t: ReturnType<typeof setup>) {
  const ask = t.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: ID1,
    to: "tl:p1",
    text: "which key?",
  });
  const tell = t.store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "em",
    to: TL,
    text: "go on",
  });
  const stranger = t.store.addMessage({
    kind: "session-tell",
    type: "message",
    from: STRANGER,
    to: "tl:p1",
    text: "hi",
  });
  const held = t.store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:p1",
    to: "owner",
    text: "FYI",
  });
  const toEm = t.store.addMessage({
    kind: "session-tell",
    type: "message",
    from: ID1,
    to: "em",
    text: "for the EM",
  });
  return { ask, tell, stranger, held, toEm };
}

describe("devd inbox text lines", () => {
  test("as a TL: senders by session name, no arrow to the TL's own addresses", async () => {
    const t = setup();
    const m = messages(t);
    const res = await t.cli(["inbox", "--peek"], as(TL));
    expect(res.code).toBe(0);
    expect(res.out).toBe(
      [
        `${m.ask}  ask  eng:A-1  which key?`,
        `${m.tell}  message  em  go on`,
        `${m.stranger}  message  ${STRANGER}  hi`,
        "",
      ].join("\n"),
    );
    expect(res.out).not.toContain(" -> ");
  });

  test("as the EM: its own lines lose the arrow, a held TL-to-owner line keeps it", async () => {
    const t = setup();
    const m = messages(t);
    const res = await t.cli(["inbox", "--peek"], as(EM1));
    expect(res.code).toBe(0);
    expect(res.out).toBe(
      [
        `${m.toEm}  message  eng:A-1  for the EM`,
        `${m.held}  message  tl:p1 -> owner  FYI`,
        "",
      ].join("\n"),
    );
  });

  test("devd inbox --json is the stored rows, as before", async () => {
    const t = setup();
    messages(t);
    const res = await t.cli(["inbox", "--json", "--peek"], as(TL));
    expect(res.code).toBe(0);
    const rows = t.store.pendingMessages([TL, "tl:p1"]);
    expect(rows.map((r) => r.from_addr)).toEqual([ID1, "em", STRANGER]);
    expect(res.out).toBe(`${JSON.stringify({ messages: rows }, null, 2)}\n`);
  });

  test("devd messages keeps the stored sender and the arrow", async () => {
    const t = setup();
    const m = messages(t);
    const res = await t.cli(["messages", "tl:p1"]);
    expect(res.out).toContain(`${m.ask}  ask  ${ID1} -> tl:p1  which key?`);
  });
});
