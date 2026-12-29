import { expect, test } from "bun:test";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { auditBoard } from "../../helpers/audit-board.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

type Row = { card: string; start: number; end: "blocked" | "done" | "running" };

const STATES = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };

/** Runs the real `devd tick` twice, 11 minutes apart, in a temporary HOME holding the seeded store. */
async function fleet(cards: [string, string][], rows: Row[]) {
  const clock = new FakeClock(START);
  const home = homeWith({
    claude_model: "m",
    connections: {
      c: { kind: "linear", workspace: "w", team: "A", api_key_env: "KEY", states: STATES },
    },
    projects: { p: { connection: "c", repo: "/r/p" } },
    // An install with a tech lead: the blocker is held by `tl:p`.
    machines: { a: { slots: 2, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/a"] } } },
    tick: { auto_spawn: true },
  });
  const path = join(home, ".devd", "devd.db");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const board = auditBoard(store);
  for (const [card, state] of cards) {
    board.put(card, state);
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse(card),
      title: "t",
      state_id: "s",
      state_name: state,
      url: "u",
      refreshed_at: START,
    });
  }
  const session = (n: number, role: "em" | "tl" | "engineer", card: string | null, at: number) =>
    store.insertSession({
      session_id: id(n),
      name: `${role}:${n}`,
      role,
      card_id: card,
      project: role === "em" || role === "engineer" ? null : "p",
      machine: "hq",
      runtime: "fake",
      handle: `h${n}`,
      cwd: tempDir(),
      status: "running",
      started_at: at,
    });
  session(1, "em", null, START);
  session(2, "tl", null, START);
  rows.forEach((r, i) => {
    session(10 + i, "engineer", r.card, r.start);
    if (r.end === "blocked") {
      store.appendEvent("card.blocked", { card: r.card, session: id(10 + i), reason: "why" });
      store.recordSessionExit(id(10 + i), null);
    }
    if (r.end === "done") store.recordSessionExit(id(10 + i), "done");
  });
  store.close();
  const reply = (stdout: string): CommandResult => ({ exitCode: 0, stdout, stderr: "" });
  class Quiet extends StubRunner {
    override async pane() {
      return ok("quiet");
    }
    override async idle() {
      return ok(0);
    }
  }
  const deps: CliDeps = {
    ...depsFor(
      { home, clock, cwd: tempDir() },
      () => {},
      () => {},
    ),
    env: { HOME: home, KEY: "k" },
    tracker: board.factory,
    runner: () => new Quiet(),
    tick: {
      seams: {
        scan: async () => reply(JSON.stringify({ rows: [] })),
        raiseCap: async () => reply(""),
        spawn: async () => reply(""),
        worker: {
          live: async () => ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 1 }),
          stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
        },
      },
    },
  };
  await main(["tick"], deps);
  clock.advance(11 * MIN);
  await main(["tick"], deps);
  const after = Store.open(path, clock);
  if (!after.ok) throw new Error("store");
  const findings = after.value
    .eventsOfKind("audit.pass")
    .flatMap((e) => JSON.stringify(e.data.queued).match(/"ready-no-engineer":(\d+)/)?.[1] ?? [])
    .map(Number);
  const to = after.value
    .messagesOf(["em", "tl:p"])
    .filter((m) => m.text.includes("ready-no-engineer (T-1):"))
    .map((m) => m.to_addr)
    .sort();
  const blockers = after.value.listBlockers().map((b) => [b.card, b.owner, b.cause]);
  after.value.close();
  return { findings, to, blockers };
}

test("a fleet with no running Engineer opens the blocker of the TL and tells nobody", async () => {
  const done = (n: number): Row => ({ card: `D-${n}`, start: START - 9, end: "blocked" });
  const r = await fleet(
    [
      ["D-1", "Done"],
      ["D-2", "Done"],
      ["D-3", "Done"],
      ["T-1", "Todo"],
    ],
    [done(1), done(2), done(3)],
  );
  expect(r.findings).toEqual([1]);
  // A ready card of a known project is the blocker of its TL: its one message is the delivery
  // of that blocker, and nothing goes to the EM or the owner.
  expect(r.to).toEqual(["tl:p"]);
  expect(r.blockers).toEqual([["T-1", "tl:p", "audit-ready-no-engineer"]]);
});

test("a current blocked card or a running Engineer covers a ready card", async () => {
  const blocked = await fleet(
    [["T-1", "Todo"]],
    [{ card: "T-1", start: START - 9, end: "blocked" }],
  );
  expect(blocked).toEqual({ findings: [], to: [], blockers: [] });
  const running = await fleet(
    [["T-1", "Todo"]],
    [
      { card: "T-1", start: START - 9, end: "blocked" },
      { card: "T-1", start: START - 5, end: "running" },
    ],
  );
  expect(running).toEqual({ findings: [], to: [], blockers: [] });
});

test("a blocked row that a newer finished row replaced does not cover the card", async () => {
  const r = await fleet(
    [["T-1", "Todo"]],
    [
      { card: "T-1", start: START - 9, end: "blocked" },
      { card: "T-1", start: START - 5, end: "done" },
    ],
  );
  expect(r.findings).toEqual([1]);
  // A ready card of a known project is the blocker of its TL: its one message is the delivery
  // of that blocker, and nothing goes to the EM or the owner.
  expect(r.to).toEqual(["tl:p"]);
  expect(r.blockers).toEqual([["T-1", "tl:p", "audit-ready-no-engineer"]]);
});
