/** A repeated `devd ask` after an answer wakes nobody and the asker reads the answer again. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { answerCommand, askCommandWith } from "../../../src/cli/messages.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EM = "55555555-5555-4555-8555-555555555555";
const TL = "11111111-1111-4111-8111-111111111111";

const row = (over: Partial<NewSession>): NewSession => ({
  session_id: EM,
  name: "em",
  role: "em",
  card_id: null,
  project: null,
  machine: "hq",
  runtime: "claude",
  handle: "h",
  cwd: "/w",
  status: "running",
  started_at: 1_000,
  ...over,
});

function rig() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
      projects: { P: { repo: "/p" } },
    }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession(row({}));
  opened.value.insertSession(row({ session_id: TL, name: "tl:P", role: "tl", project: "P" }));
  opened.value.setIdleSince(TL, 1);
  opened.value.close();
  const delivered: string[] = [];
  const output: string[] = [];
  const run = async (session: string, verb: "ask" | "answer", args: string[]) => {
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
      env: { HOME: home, DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: session },
      cwd: "/nonexistent",
      out: (text) => output.push(text),
      err: () => {},
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no runner: nothing may be typed");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
    };
    if (verb === "ask")
      return askCommandWith(async (_d, _c, to) => {
        delivered.push(to);
      })(args, deps);
    return answerCommand(args, deps);
  };
  const read = <T>(f: (s: Store) => T): T => {
    const s = Store.open(dbPath, new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return f(s.value);
    } finally {
      s.value.close();
    }
  };
  const tick = async (at = 5_000) => {
    const clock = new FakeClock(at);
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const runner = new StubRunner();
    runner.activity = async () => ({ ok: true, value: { quiet_s: 0, tool_running: false } });
    const typed: string[] = [];
    const cli = depsFor(
      { home, clock },
      () => {},
      () => {},
    );
    try {
      await tickPass(
        { ...cli, runner: () => runner },
        {},
        {
          store: opened.value,
          clock,
          runner,
          lockDir: join(home, "locks"),
          rolesDir: home,
          waitsDir: home,
          typeInto: async (_row, text) => {
            typed.push(text);
            return null;
          },
        },
        main,
      );
      return typed;
    } finally {
      opened.value.close();
    }
  };
  return { run, read, delivered, tick, output };
}

test("a repeat of an answered ask is read, not delivered, and the asker gets the answer", async () => {
  const r = rig();
  expect(await r.run(EM, "ask", ["tl:P", "which branch?"])).toBe(0);
  expect(r.delivered).toEqual([]);
  const first = r.read((s) => s.maxMessageId());
  expect(await r.tick()).toEqual([`devd: new message ${first} from em; run devd inbox`]);
  // The same backstop query finds the first ask, so the check below is not vacuous.
  expect(r.read((s) => s.getMessage(first)?.acked_at)).toBeNull();
  expect(r.read((s) => s.pendingMessages(["tl:P"]).map((m) => m.id))).toEqual([first]);
  expect(await r.run(TL, "answer", [String(first), "main"])).toBe(0);
  expect(await r.run(EM, "ask", ["tl:P", "which branch?"])).toBe(0);
  // The first pointer remains outstanding; the repeat is already read.
  expect(r.delivered).toEqual([]);
  // The ready asker gets the answer pointer; the repeated question is not delivered.
  expect(await r.tick()).toEqual([
    `devd: new messages ${first + 1}, ${first + 3} from tl:P; run devd inbox`,
  ]);
  const repeat = first + 2;
  expect(r.read((s) => s.getMessage(repeat)?.acked_at)).not.toBeNull();
  // The poll backstop and the inbox of the target find nothing from the repeat.
  expect(r.read((s) => s.pendingMessages(["tl:P"]).filter((m) => m.id === repeat))).toEqual([]);
  expect(
    r.read((s) =>
      s
        .pendingMessages([EM])
        .filter((m) => m.reply_to === repeat)
        .map((m) => m.text),
    ),
  ).toEqual(["main"]);
});

test("a repeat of an unanswered ask is still unread", async () => {
  const r = rig();
  await r.run(EM, "ask", ["tl:P", "which branch?"]);
  await r.run(EM, "ask", ["tl:P", "which branch?"]);
  expect(r.read((s) => s.pendingMessages(["tl:P"]).length)).toBe(2);
});

test("authenticated managers can continue independent work after asking", async () => {
  const cases: [string, string][] = [
    [EM, "tl:P"],
    [TL, "em"],
  ];
  for (const [session, target] of cases) {
    const r = rig();
    expect(await r.run(session, "ask", [target, "which branch?"])).toBe(0);
    expect(r.output.join("")).toBe(
      `queued 1; only dependent work waits; continue independent work; do not wait or poll for the answer\n`,
    );
  }
});

const ENG = "22222222-2222-4222-8222-222222222222";
const engineer = (status: "running" | "idle") => {
  const r = rig();
  r.read((s) =>
    s.insertSession(
      row({ session_id: ENG, name: "eng:P-1", role: "engineer", card_id: "P-1", project: "P" }),
    ),
  );
  if (status === "idle") r.read((s) => s.setIdleSince(ENG, 1));
  return r;
};

test("an Engineer that asks the TL goes on with independent work", async () => {
  const r = engineer("running");
  expect(await r.run(ENG, "ask", ["tl:P", "which branch?"])).toBe(0);
  const line = r.output.join("");
  expect(line).toContain("only dependent work waits");
  expect(line).not.toContain("end your turn");
  expect(r.read((s) => s.getSession(ENG)?.status)).toBe("running");
});

test("the answer to a working Engineer arrives by message with no resume", async () => {
  const r = engineer("running");
  await r.run(ENG, "ask", ["tl:P", "which branch?"]);
  const ask = r.read((s) => s.maxMessageId());
  expect(await r.run(TL, "answer", [String(ask), "main"])).toBe(0);
  const pending = r.read((s) => s.pendingMessages([ENG]));
  expect(pending.map((m) => [m.text, m.reply_to])).toEqual([["main", ask]]);
  expect(r.read((s) => s.getSession(ENG)?.status)).toBe("running");
  expect(r.read((s) => s.getSession(ENG)?.resumed_at ?? null)).toBeNull();
  expect(r.read((s) => s.eventsOfKind("session.resume").length)).toBe(0);
});
