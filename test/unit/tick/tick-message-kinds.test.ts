import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { GROOMED } from "../../helpers/tl-wake-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const M1 = { projectId: "pr", milestone: "M1", milestoneOrder: 1 };

test("the real tick stores each notice with its kind and the sender it had before", async () => {
  // The store path is `$HOME/.devd/devd.db`, so a temporary HOME keeps the run local.
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: {
        hq: { slots: 4 },
        w1: { slots: 6, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
      },
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: "/r", connection: "c" } },
    }),
  );
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "tl-1",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/r",
    status: "running",
    started_at: 1,
  });
  store.setIdleSince("tl-1", NOW - 120_000);
  const fake = new FakeTracker(STATES);
  fake.put("A-1", "Backlog", "urgent draft", GROOMED, { ...M1, priority: 1 });
  fake.put("A-2", "Backlog", "medium draft", GROOMED, { ...M1, priority: 3 });
  fake.put("A-3", "Backlog", "parked urgent draft", GROOMED, { ...M1, priority: 1 });
  fake.put("A-4", "Todo", "medium todo", GROOMED, { ...M1, priority: 3 });
  store.addSpecReview({
    card_id: "A-4",
    round: 1,
    verdict: "PASS",
    reply: "",
    draft_sha256: "x",
    draft: null,
  });
  seedSpecState(store, "A-4", "PASS", GROOMED);
  recordPark(store, { card: "A-3", project: "p", reason: "wait", by: "tl", until: null });
  // A note to the TL that nobody read for three hours: the audit tells the EM, as devd.
  clock.advance(-3 * 3_600_000);
  store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "em",
    to: "tl:p",
    text: "old note",
  });
  clock.advance(3 * 3_600_000);
  store.close();
  const { factory } = fakeFactory({ c: fake });
  const spawned: string[] = [];
  const out: string[] = [];
  const runner = new StubRunner();
  const reply = { exitCode: 0, stdout: "", stderr: "" };
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key" },
    cwd: "/nonexistent",
    out: (t) => out.push(t),
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
        raiseCap: async () => reply,
        spawn: async (argv: readonly string[]) => {
          spawned.push(argv.join(" "));
          return reply;
        },
        worker: {
          live: async () =>
            ok({
              result: "ok",
              sessions: [],
              foreign: [],
              load1: 0,
              cores: 4,
              box: { n: 0, cap: 1 },
            }),
          stopUnit: async () => {
            throw new Error("no worker");
          },
        },
      },
    },
  };

  await main(["tick"], deps);
  expect(spawned).toEqual([]);
  expect(runner.detached).toEqual([]);
  const READY_LOW =
    'devd tick: ready-low: 1 ready, floor 5. Groom in this order: A-1, A-2. Park each one that must wait, with the reason, so the tick stops naming it: devd card park <card> --reason "<why>".';
  const FREE_SLOT =
    'devd tick: worker w1 has a free slot and A-1 needs grooming: it has no passed spec review. Groom it, or park it with the reason so the tick stops naming it: devd card park A-1 --reason "<why>".';
  const AUDIT =
    "devd audit: stale-message (tl:p): a message to the EM or a TL has stayed unacked for 30 minutes";
  const read = () => {
    const o = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
    if (!o.ok) throw new Error(o.error.kind);
    const rows = o.value.messagesOf(["em", "tl:p"]).map((m) => ({
      id: m.id,
      from: m.from_addr,
      to: m.to_addr,
      kind: m.message_kind,
      text: m.text,
      urgency: m.urgency,
      type: m.type,
      acked: m.acked_at,
      card: m.card_id,
      replyTo: m.reply_to,
    }));
    const sent = o.value
      .eventsOfKind("tlwake.sent")
      .map((e) => [e.data.key, e.data.message, e.data.kind]);
    const pass = o.value.eventsOfKind("audit.pass").map((e) => [e.data.queued, e.data.delivered]);
    const push = o.value.eventsOfKind("owner.push-class").length;
    o.value.close();
    return { rows, sent, pass, push };
  };
  const first = read();
  const base: { type: "message"; acked: null; card: null; replyTo: null } = {
    type: "message",
    acked: null,
    card: null,
    replyTo: null,
  };
  // Its own sender: the tick's caller, as before this card. Both tells to the TL are `high`.
  expect(first.rows).toEqual([
    {
      ...base,
      id: 1,
      from: "em",
      to: "tl:p",
      kind: "session-tell",
      text: "old note",
      urgency: "high",
    },
    {
      ...base,
      id: 2,
      from: "owner",
      to: "tl:p",
      kind: "free-slot-ready-card",
      text: FREE_SLOT,
      urgency: "high",
    },
    {
      ...base,
      id: 3,
      from: "owner",
      to: "tl:p",
      kind: "ready-low",
      text: READY_LOW,
      urgency: "high",
    },
    // `sendAs`: the audit wake is stored from devd, with the kind of its finding.
    {
      ...base,
      id: 4,
      from: "devd",
      to: "em",
      kind: "audit-stale-message-em",
      text: AUDIT,
      urgency: "high",
    },
  ]);
  // The events that fold a repeat: the keys, the stored message and the finding that was queued.
  expect(first.sent).toEqual([["tlwake:p:A-1:w1", 2, "groom"]]);
  expect(first.pass).toEqual([[{ "stale-message": 1 }, 1]]);
  expect(first.push).toBe(0);

  // A second pass of the same state repeats nothing: same rows, same events.
  clock.advance(60_000);
  await main(["tick"], deps);
  const second = read();
  expect(second.rows).toEqual(first.rows);
  expect(second.sent).toEqual(first.sent);
  // The repeat is queued again and folded: nothing is delivered.
  expect(second.pass).toEqual([...first.pass, [{ "stale-message": 1 }, 0]]);
});
