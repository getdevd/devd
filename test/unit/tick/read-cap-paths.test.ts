import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { TrackerError } from "../../../src/trackers/tracker.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { seedSpecState, specPass, VALID_CARD_TEXT } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { forbidWideTickReads } from "../../helpers/wide-reads.ts";

forbidWideTickReads();

/** The required allowance, written out so a change of the constant fails these tests. */
const CAP = 24;
/** The own read share of the finish step. */
const FINISH_READS = 20;

const NOW = 1_800_000_000_000;
const COMMIT = "a".repeat(40);
const STATES = [
  { id: "s-backlog", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
/** Todo, In Progress and Backlog in turn. */
const OPEN = ["Todo", "In Progress", "Backlog"];
const CARDS = Array.from({ length: 2 * CAP }, (_, i) => `R-${i + 1}`);
const sid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;

/** A fake tracker that records each read that reaches it, and fails the ones in `failOn`. */
class CountingTracker extends FakeTracker {
  readonly asked: string[] = [];
  readonly failOn = new Set<number>();
  constructor() {
    super(STATES);
  }
  override card(...args: Parameters<FakeTracker["card"]>) {
    this.asked.push(args[0]);
    if (this.failOn.has(this.asked.length))
      return Promise.resolve(err<TrackerError>({ kind: "request-failed", detail: "injected" }));
    return super.card(...args);
  }
}

type Rig = {
  readonly tracker: CountingTracker;
  readonly db: <T>(body: (s: Store) => T) => T;
  readonly home: string;
  readonly rows: Record<string, unknown>[];
};

/** One project and a fake tracker; each read goes through the real `devd tick` entry point. */
async function world(setup: (rig: Rig) => void | Promise<void>, workers = false) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, "linear.key"), "key\n");
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: {
        hq: { slots: 20 },
        ...(workers
          ? {
              w1: {
                slots: 4,
                ssh: { host: "h", user: "u", key: "/k" },
                repos: { reads: ["/w/reads"] },
              },
            }
          : {}),
      },
      maxEngineers: 20,
      linear: { key_file: join(home, "linear.key") },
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
      projects: { reads: { repo: "/r/a", connection: "c", current_milestone: "M3" } },
    }),
  );
  const clock = new FakeClock(NOW);
  const dbPath = join(home, ".devd", "devd.db");
  const db = <T>(body: (s: Store) => T): T => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  const tracker = new CountingTracker();
  tracker.projectList = [{ id: "pid", name: "reads", url: "u" }];
  const { factory } = fakeFactory({ c: tracker });
  const rows: Record<string, unknown>[] = [];
  // The cursor fields a scan adds to its output; empty for a scan with no cursor.
  const scanTail: Record<string, unknown> = {};
  // The one-time stage backfill has reported done: its reads are not the reads under test.
  db((s) => s.appendEvent("tick.stage-backfill", { done: true }));
  await setup({ tracker, db, home, rows });
  const runner = new StubRunner();
  const never = async () => {
    throw new Error("no worker");
  };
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
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({ rows, ...scanTail }),
          stderr: "",
        }),
        raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        worker: { live: never, stopUnit: never },
        tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      },
    },
  };
  const errors = () => db((s) => s.eventsOfKind("tick.error"));
  const acts = (action: string) =>
    db((s) =>
      s
        .eventsOfKind("tick.act")
        .filter((e) => e.data.action === action)
        .map((e) => String(e.data.card)),
    );
  /** The reads a pass makes, as the count of tracker calls it adds. */
  const pass = async () => {
    const before = tracker.asked.length;
    await main(["tick"], deps);
    return tracker.asked.length - before;
  };
  /** The tick.error events a pass adds, and the reads it makes. */
  const stuckSeen = () => db((s) => s.eventsOfKind("tick.stuck-seen")).length;
  return { tracker, db, errors, acts, pass, stuckSeen, scanTail };
}

/**
 * A session row named `eng:<card>`; `gone` marks it ended. HQ resumes at most 4 Engineers, so
 * a row is not an Engineer unless a test needs the card refresh of a resume.
 */
function session(
  rig: Rig,
  i: number,
  card: string,
  status: "running" | "gone",
  role: "engineer" | "tl" = "tl",
) {
  const cwd = join(rig.home, `worktree-${i}`);
  mkdirSync(cwd, { recursive: true });
  rig.db((s) => {
    insertOpen(s, {
      session_id: sid(i),
      name: `eng:${card}`,
      role,
      card_id: card,
      // A TL of its own project: HQ resumes four Engineers at most, and one TL per project.
      project: role === "tl" ? `other-${i}` : "reads",
      machine: "hq",
      runtime: "fake",
      handle: sid(i),
      cwd,
      status: "running",
      started_at: 1_000,
    });
    if (role === "engineer") seedSpecState(s, card, "PASS", "", `card ${card}`);
    // The scan rows exercise project rules. Keep fixture TLs out of crash recovery,
    // which now runs earlier in the same tick and would consume these rows first.
    if (status === "gone") s.recordSessionExit(sid(i), role === "tl" ? "blocked" : null);
  });
}

const row = (card: string, extra: Record<string, unknown>) => ({
  project: "reads",
  card_id: card,
  machine: "hq",
  unread_count: 0,
  exit_reason: null,
  blocked_reason: null,
  ...extra,
});

/** An In Progress card of the current milestone with no Engineer: the stuck check sees it. */
function stuckCard(rig: Rig) {
  rig.tracker.put("S-1", "In Progress", "stuck", "", {
    milestone: "M3",
    milestoneOrder: 1,
    project: "reads",
    projectId: "pid",
  });
}

type Path = {
  readonly name: string;
  readonly setup: (rig: Rig) => void;
  /** The reads one pass makes on this path; the shared cap unless the step has its own share. */
  readonly reads?: number;
  /** The tick.act action (or card.finished) that is the stage work of one card. */
  readonly worked: (w: Awaited<ReturnType<typeof world>>) => string[];
};

/** Gone rows of 12 cards; the rows at `engineers` hold an Engineer, the others a TL. */
const gone = (rig: Rig, engineers: readonly number[] = []) => {
  CARDS.forEach((card, i) => {
    open(rig, card, OPEN[i % 3] ?? "Todo");
    session(rig, i + 1, card, "gone", engineers.includes(i) ? "engineer" : "tl");
    rig.rows.push(row(card, { attention: "gone" }));
  });
  stuckCard(rig);
};

const stopping = (rig: Rig) => {
  CARDS.forEach((card, i) => {
    rig.tracker.put(card, "Done");
    session(rig, i + 1, card, "running");
    rig.rows.push(
      row(card, {
        attention: "quiet",
        state: "running",
        idle_s: 600,
        tool_running: false,
      }),
    );
  });
  stuckCard(rig);
};

const blocked = (rig: Rig) => {
  CARDS.forEach((card, i) => {
    const dep = `D-${i + 1}`;
    rig.tracker.put(card, OPEN[i % 3] ?? "Todo");
    rig.tracker.put(dep, "Done");
    session(rig, i + 1, card, "gone");
    rig.db((s) => {
      s.appendEvent("review.call", { card, outcome: "fail" });
      s.appendEvent("card.blocked", { card, session: sid(i + 1), reason: `waits for ${dep}` });
    });
    rig.rows.push(row(card, { attention: "blocked", blocked_reason: `waits for ${dep}` }));
  });
  stuckCard(rig);
};

/** An open card whose text and spec review a start would admit, so the tick leaves a Todo one where it is. */
function open(rig: Rig, card: string, state: string, title = card) {
  rig.tracker.put(card, state, title, VALID_CARD_TEXT);
  rig.db((s) => specPass(s, card, VALID_CARD_TEXT, title));
}

/** Cards that landed with a PASS check and wait for their closeout and the move to Done. */
function land(rig: Rig, cards: readonly string[]) {
  cards.forEach((card, i) => {
    open(rig, card, OPEN[i % 3] ?? "Todo", `title ${card}`);
    rig.db((s) => {
      s.appendEvent("card.landed", { card, connection: "c" });
      s.recordLanding(CardId.parse(card), COMMIT);
      s.recordPmvVerdict(
        {
          card_id: CardId.parse(card),
          commit_sha: COMMIT,
          verdict: "PASS",
          criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
        },
        { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      );
    });
  });
}

const landed = (rig: Rig) => {
  land(rig, CARDS);
  stuckCard(rig);
};

const PATHS: readonly Path[] = [
  {
    name: "row: a resumed Engineer's card text is refreshed by a read, behind other reads",
    setup: (rig) => gone(rig, [CAP - 1, CAP, CAP + 1]),
    worked: (w) => w.acts("resume"),
  },
  {
    name: "row: a gone row's card is read before the session resumes",
    setup: gone,
    worked: (w) => w.acts("resume"),
  },
  {
    name: "row: a finished Engineer's card is read before the session stops",
    setup: stopping,
    worked: (w) => w.acts("stop"),
  },
  {
    name: "row: a blocked row's dependency cards are read before the session resumes",
    setup: blocked,
    worked: (w) => w.acts("resume"),
  },
  {
    name: "card: a landed card is read before its closeout and move to Done",
    setup: landed,
    // The finish step reads inside its own share of 20, not the shared cap.
    reads: FINISH_READS,
    worked: (w) => w.db((s) => s.eventsOfKind("card.finished")).map((e) => String(e.data.card)),
  },
];

describe("devd tick, the read cap on each read path", () => {
  for (const path of PATHS) {
    test(`${path.name}: the cap of reads, no tick.error, every card served within the next passes`, async () => {
      const w = await world(path.setup);
      const reads = path.reads ?? CAP;
      expect(await w.pass()).toBe(reads);
      expect(w.errors()).toHaveLength(0);
      // The work that reads no card still ran after the cap.
      expect(w.stuckSeen()).toBe(1);
      expect(await w.pass()).toBe(reads);
      expect(w.errors()).toHaveLength(0);
      for (let i = 0; i < 8; i++) await w.pass();
      expect(w.errors()).toHaveLength(0);
      expect(new Set(w.tracker.asked.filter((c) => c.startsWith("R-"))).size).toBe(2 * CAP);
      expect(new Set(path.worked(w))).toEqual(new Set(CARDS));
    });
  }

  const gonePath = PATHS.find((p) => p.name.includes("gone row"));
  for (const n of [CAP - 1, CAP, CAP + 1]) {
    test(`a real read failure on read ${n} writes one tick.error; a capped attempt writes none and calls nothing`, async () => {
      const w = await world(gonePath?.setup ?? (() => {}));
      w.tracker.failOn.add(n);
      const first = await w.pass();
      expect(first).toBe(CAP);
      const second = n === CAP + 1 ? await w.pass() : 0;
      expect(second).toBe(n === CAP + 1 ? CAP : 0);
      expect(w.errors()).toHaveLength(1);
      expect(w.errors()[0]?.data.stage).toBe("card");
      expect(w.errors()[0]?.data.error).toContain("injected");
      expect(w.tracker.asked).toHaveLength(n === CAP + 1 ? 2 * CAP : CAP);
    });
  }

  test("refresh: the cap ends at the last read of the cap before an Engineer's refresh; the resume waits and runs later", async () => {
    const w = await world((rig) => gone(rig, [CAP - 1, CAP, CAP + 1]));
    expect(await w.pass()).toBe(CAP);
    expect(w.errors()).toHaveLength(0);
    // The cap-th card was read, its refresh was refused: it is not resumed yet.
    expect(new Set(w.acts("resume"))).toEqual(
      new Set(Array.from({ length: CAP - 1 }, (_, i) => `R-${i + 1}`)),
    );
    expect(await w.pass()).toBe(CAP);
    for (let i = 0; i < 4; i++) await w.pass();
    expect(w.errors()).toHaveLength(0);
    expect(new Set(w.acts("resume"))).toEqual(new Set(CARDS));
  });

  test("refresh: the session of the row whose refresh the cap refused is carried to the next pass", async () => {
    const w = await world((rig) => gone(rig, [CAP - 1, CAP, CAP + 1]));
    Object.assign(w.scanTail, { exit_next: "g9", exit_batches: 1 });
    await w.pass();
    const carried = w.db((s) => s.eventsOfKind("tick.exit-cursor").at(-1)?.data.carry);
    // The cap-th card was read and its refresh refused; the later cards were never reached.
    expect(carried).toEqual({ reads: Array.from({ length: CAP + 1 }, (_, i) => CAP + i).map(sid) });
  });

  for (const n of [CAP - 1, CAP]) {
    test(`refresh: a real failure on read ${n}, the refresh read, writes one tick.error and the resume goes on`, async () => {
      // The Engineer row is the ${n - 1}th: ${n - 2} reads of other rows come first.
      const w = await world((rig) => gone(rig, [n - 2]));
      w.tracker.failOn.add(n);
      expect(await w.pass()).toBe(CAP);
      expect(w.tracker.asked.indexOf(`R-${n - 1}`)).toBe(n - 2);
      expect(w.errors()).toHaveLength(1);
      expect(w.errors()[0]?.data.card).toBe(`R-${n - 1}`);
      expect(w.errors()[0]?.data.error).toContain("injected");
      expect(w.acts("resume")).toContain(`R-${n - 1}`);
      await w.pass();
      expect(w.errors()).toHaveLength(1);
    });
  }

  test("refresh: a real failure on the first refresh read of the next pass writes one tick.error; the capped refresh before it was silent", async () => {
    // Pass 1: TL rows, then the Engineer's card read (the last of the cap); its refresh is refused.
    // Pass 2 reads that card first (7th), then its refresh (8th), which fails.
    const w = await world((rig) => gone(rig, [CAP - 1]));
    w.tracker.failOn.add(CAP + 2);
    expect(await w.pass()).toBe(CAP);
    expect(w.errors()).toHaveLength(0);
    expect(w.acts("resume")).not.toContain(`R-${CAP}`);
    expect(await w.pass()).toBe(CAP);
    expect(w.tracker.asked.slice(CAP, CAP + 2)).toEqual([`R-${CAP}`, `R-${CAP}`]);
    expect(w.errors()).toHaveLength(1);
    expect(w.errors()[0]?.data.card).toBe(`R-${CAP}`);
    expect(w.errors()[0]?.data.error).toContain("injected");
    expect(w.acts("resume")).toContain(`R-${CAP}`);
    for (let i = 0; i < 3; i++) await w.pass();
    expect(w.errors()).toHaveLength(1);
  });

  test("a stage that reads every pass does not starve a stage the cap refused", async () => {
    const w = await world((rig) => {
      CARDS.forEach((card, i) => {
        // Done cards: their rows are read again in each pass and never finish.
        rig.tracker.put(card, "Done");
        session(rig, i + 1, card, "gone");
        rig.rows.push(row(card, { attention: "gone" }));
      });
      land(rig, ["L-1", "L-2"]);
    });
    for (let i = 0; i < 10; i++) await w.pass();
    expect(w.errors()).toHaveLength(0);
    expect(new Set(w.tracker.asked.filter((c) => c.startsWith("R-"))).size).toBe(2 * CAP);
    const finished = w.db((s) => s.eventsOfKind("card.finished")).map((e) => String(e.data.card));
    expect(new Set(finished)).toEqual(new Set(["L-1", "L-2"]));
  });
});
