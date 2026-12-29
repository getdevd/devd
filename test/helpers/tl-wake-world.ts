/** The shared world of the TL slot wake tests. */

import { expect } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import type { Config } from "../../src/core/config.ts";
import { Store } from "../../src/core/store.ts";
import type { SlotCtx } from "../../src/tick/finish.ts";
import { newTally, type TlWakeRead } from "../../src/tick/pass.ts";
import { wakeIdleTl } from "../../src/tick/tl-wake.ts";
import { withAlarmTold } from "./alarm-messages.ts";
import { FakeTracker, fakeFactory } from "./fake-tracker.ts";
import { passReadyCards } from "./ready-pass.ts";
import { tempDir } from "./tmp.ts";

const NOW = 1_800_000_000_000;
export const MIN = 60_000;
const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
export const M1 = { projectId: "pr", milestone: "M1", milestoneOrder: 1 };

/** A store, a fake tracker and a slot ctx for project p with one idle TL and worker w1. */
export function world() {
  const dir = tempDir();
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" } },
    machines: {
      hq: { slots: 4 },
      w1: { slots: 1, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
    },
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  passReadyCards(store, fake, "Todo");
  const { factory } = fakeFactory({ c: fake });
  const pushed: { id: number; text: string }[] = [];
  const told = withAlarmTold(store, pushed, "ready-low", "tl:p");
  const records: TlWakeRead[] = [];
  const mode = { printId: true };
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: factory,
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    seams: { spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    failed: false,
    tally: newTally(),
    wakeRead: (r) => records.push(r),
    // Stores the message as `devd tell` does and prints what it prints.
    tell: async (argv: readonly string[]) => {
      const text = argv[2] ?? "";
      const id = store.addMessage({
        kind: "session-tell",
        type: "message",
        from: "tick",
        to: "tl:p",
        text,
      });
      pushed.push({ id, text });
      return { exitCode: 0, stdout: mode.printId ? `queued ${id}\n` : "sent\n", stderr: "" };
    },
  };
  let tls = 0;
  /** Starts a new `tl:p` session, idle for two minutes. */
  const startTl = () => {
    if (tls > 0) store.recordSessionExit(`tl-p-${tls}`, null);
    tls++;
    const id = `tl-p-${tls}`;
    store.insertSession({
      session_id: id,
      name: "tl:p",
      role: "tl",
      card_id: null,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: clock.now(),
    });
    store.setIdleSince(id, clock.now() - 120_000);
    return id;
  };
  startTl();
  let engs = 0;
  /** An Engineer session of the card, ended with `reason` (null: a plain end) or left running. */
  const engineer = (card: string, reason: "blocked" | null | "running", machine = "w1") => {
    engs++;
    const id = `eng-${card}-${engs}`;
    store.insertSession({
      session_id: id,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine,
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: clock.now(),
    });
    if (reason === "running") return;
    store.recordSessionExit(id, reason);
    store.appendEvent("session.exit", { session: id, at: clock.now() });
  };
  const ackLast = () => {
    const last = told.at(-1);
    if (last === undefined) throw new Error("no wake to ack");
    const acked = store.ackMessages([last.id], ["tl:p"]);
    expect(acked.ok).toBe(true);
  };
  /** One wake pass after `advanceMin` minutes; the card it names, or null. */
  const pass = async (advanceMin: number): Promise<string | null> => {
    clock.advance(advanceMin * MIN);
    const tl = store.newestSessionNamed("tl:p");
    if (tl !== null) store.setIdleSince(tl.session_id, clock.now() - 120_000);
    const before = told.length;
    await wakeIdleTl(ctx, "p", []);
    const text = told.length > before ? (told.at(-1)?.text ?? "") : "";
    return /A-\d+/.exec(text)?.[0] ?? null;
  };
  const sent = () => store.eventsOfKind("tlwake.sent").map((e) => e.data);
  /**
   * One wake pass after `advanceMin` minutes that runs `during` while its tracker milestone read,
   * part of the Backlog read, is suspended; the card it names, or null.
   */
  const passDuring = async (advanceMin: number, during: () => void): Promise<string | null> => {
    const read = fake.openMilestones.bind(fake);
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered = () => {};
    const inRead = new Promise<void>((r) => {
      entered = r;
    });
    fake.openMilestones = async (id: string) => {
      entered();
      await gate;
      return read(id);
    };
    const named = pass(advanceMin);
    await inRead;
    during();
    release();
    const card = await named;
    fake.openMilestones = read;
    return card;
  };
  return {
    dir,
    config,
    ctx,
    store,
    fake,
    told,
    records,
    mode,
    clock,
    startTl,
    engineer,
    ackLast,
    pass,
    passDuring,
    sent,
  };
}

/** A card text with no missing spawn field in the one-repo project of `world`. */
export const GROOMED =
  "Do it.\n\n## Acceptance criteria\n\nC1 | kind: pre-merge | assert: Check it.\n";
