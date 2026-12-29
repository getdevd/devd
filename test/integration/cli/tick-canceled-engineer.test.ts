/** A real tick pass leaves the gone Engineer of a Canceled card parked. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { FakeTransport } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const ID = "00000000-0000-4000-8000-0000000000c1";
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
];
const CONFIG = {
  claude_model: "claude-opus-5-5",
  machines: { hq: { slots: 4 } },
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p: { repo: "/repo/p", connection: "c" } },
};

async function runTick(crash: boolean, cached = true) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  const clock = new FakeClock(NOW);
  const tracker = new FakeTracker(STATES);
  // The tracker shows the card open, so only the cached Canceled row can hold the resume back.
  tracker.put("A-1", crash ? "In Progress" : "Canceled");
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  const db = <T>(body: (s: Store) => T): T => {
    const s = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  db((s) => {
    s.insertSession({
      session_id: ID,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: ID,
      cwd: home,
      status: "gone",
      started_at: 1_000,
    });
    if (cached) s.setCardStage("A-1", "todo", "canceled", "seed");
    if (cached)
      s.upsertTrackerCard({
        connection: "c",
        linear_id: LinearId.parse("A-1"),
        title: "card A-1",
        state_id: "s-cancel",
        state_name: "Canceled",
        url: "u",
        refreshed_at: NOW,
      });
    const ask = s.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: "tl:p",
      text: "park?",
    });
    s.addMessage({
      kind: "session-answer",
      type: "message",
      from: "tl:p",
      to: "eng:A-1",
      text: "close, stay parked",
      reply_to: ask,
    });
    if (!crash)
      s.addMessage({
        kind: "session-tell",
        type: "message",
        from: "devd",
        to: "eng:A-1",
        text: "continue your work",
      });
  });
  const examined: string[] = [];
  const acked: number[] = [];
  const notices: string[] = [];
  const { factory } = fakeFactory({ c: tracker });
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key" },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    transport: new FakeTransport([]),
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({
            rows: crash
              ? [{ card_id: "A-1", machine: "hq", attention: "gone", exit_reason: null }]
              : [],
          }),
          stderr: "",
        }),
        spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      },
      ctx: (ctx) => {
        const store = ctx.life.store;
        const original = store.getSession.bind(store);
        const ackAll = store.ackMessages.bind(store);
        Object.defineProperty(store, "ackMessages", {
          value: (ids: readonly number[], to: readonly string[]) => {
            acked.push(...ids);
            return ackAll(ids, to);
          },
        });
        Object.defineProperty(ctx.life, "typeInto", {
          value: async (_r: unknown, text: string) => {
            notices.push(text);
            return null;
          },
        });
        Object.defineProperty(store, "getSession", {
          value: (id: string) => {
            const row = original(id);
            // Only a read made by the recovery pass counts as an examination.
            if (row?.session_id === ID && new Error().stack?.includes("recoverOne"))
              examined.push(row.status);
            return row;
          },
        });
      },
    },
  };
  const code = await main(["tick"], deps);
  expect(code).toBe(0);
  const left = db((s) => s.pendingMessages(["eng:A-1", ID]));
  const deferrals = db((s) => s.eventsOfKind("tick.deferral").map((e) => e.data));
  return { deferrals, examined, acked, notices, resumes: runner.resumes.length, left };
}

test("the tick pass examines the gone Engineer, resumes nothing and leaves no message", async () => {
  const r = await runTick(false);
  expect(r.examined).toContain("gone");
  // The recovery guard settled the pending continue message.
  expect(r.acked).toHaveLength(2);
  expect(r.notices).toEqual([]);
  expect(r.resumes).toBe(0);
  expect(r.left).toHaveLength(0);
});

test("the tick crash resume leaves the gone Engineer of a Canceled card alone", async () => {
  const r = await runTick(true);
  expect(r.resumes).toBe(0);
  expect(r.notices).toEqual([]);
});

test("the tick crash resume of a card with no stage row reads it as todo, not as unknown", async () => {
  const r = await runTick(true, false);
  expect(JSON.stringify(r.deferrals)).not.toContain("card state unknown");
});
