import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { type NewSession, type SessionRow, Store } from "../../../src/core/store.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = 100 * DAY;
const OLD = NOW - 30 * DAY;

type Dirt = "clean" | "changes" | "commits" | "fails";
type Spec = Partial<NewSession> & { resumed?: number; exit?: number[] };

const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function setup() {
  const time = { now: NOW };
  const clock: Clock = { now: () => time.now, sleep: async () => {}, timer: () => () => {} };
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const calls: string[][] = [];
  const dirt: { path: string; branch: string; state: Dirt }[] = [];

  const runner: GitRunner = async ({ args }) => {
    calls.push([...args]);
    const hit = dirt.find(
      (d) =>
        args.includes(d.path) ||
        args.some(
          (a) =>
            a.endsWith(`refs/heads/${d.branch}`) || a.endsWith(`refs/heads/${d.branch}^{commit}`),
        ),
    );
    const state = hit?.state ?? "clean";
    if (state === "fails") return err("git cannot run");
    let stdout = "";
    if (args.includes("status") && state === "changes") stdout = " M a.ts\n";
    if (args[0] === "log" && state === "commits") stdout = "abc1234 work\n";
    return ok({ exitCode: 0, stdout, stderr: "" });
  };

  const at = (ms: number, fn: () => void) => {
    time.now = ms;
    fn();
    time.now = NOW;
  };
  let n = 0;
  const session = (spec: Spec = {}): string => {
    const { resumed, exit, ...rest } = spec;
    const row: NewSession = {
      session_id: sid(++n),
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "gone",
      started_at: OLD,
      ...rest,
    };
    store.insertSession(row);
    const id = row.session_id;
    if (resumed !== undefined) {
      at(resumed, () => store.markSessionResumed(id));
      at(exit?.[0] ?? resumed, () => store.recordSessionExit(id, null));
    }
    for (const e of exit?.slice(resumed === undefined ? 0 : 1) ?? []) {
      at(e, () =>
        store.appendEvent("session.exit", { session: id, name: row.name, reason: "done" }),
      );
    }
    return id;
  };
  const event = (kind: string, card: string, ago: number) =>
    at(NOW - ago, () => store.appendEvent(kind, { card }));
  const worktree = (card: string, state: Dirt, machine = "hq") => {
    const path = join(tempDir(), ".devd", "worktrees", card);
    mkdirSync(path, { recursive: true });
    const branch = machine === "hq" ? `devd/${card}` : `devd/${card}-${machine}`;
    store.recordWorktree({ card_id: card, machine, path, branch, created_at: 1 });
    dirt.push({ path, branch, state });
  };
  const prune = async () => {
    const mod = await import("../../../src/sessions/prune.ts").catch(() => null);
    expect(mod?.pruneSessions).toBeDefined();
    if (mod === null) throw new Error("no prune module");
    return mod.pruneSessions(store, clock, runner);
  };
  return { store, calls, session, event, worktree, prune };
}

/** A target gone row with an older and a newer sibling in its name and card groups. */
function withSiblings(spec: Spec) {
  const t = setup();
  const started = spec.started_at ?? OLD;
  const target = t.session({ exit: [OLD], ...spec });
  t.session({ started_at: started - DAY, exit: [OLD] });
  t.session({ started_at: started + DAY, exit: [OLD] });
  return { ...t, target };
}

const edges: [string, number, boolean][] = [
  ["exactly 7 days old", 7 * DAY, false],
  ["7 days plus 1 ms", 7 * DAY + 1, true],
  ["3 days old", 3 * DAY, false],
];

describe("age rules", () => {
  test("olderThan is now minus 7 days", async () => {
    expect((await setup().prune()).olderThan).toBe(new Date(NOW - 7 * DAY).toISOString());
  });

  for (const [label, age, pruned] of edges) {
    test(`started_at ${label}`, async () => {
      const t = withSiblings({ started_at: NOW - age });
      expect((await t.prune()).ids.includes(t.target)).toBe(pruned);
    });
    test(`resumed_at ${label}`, async () => {
      const t = withSiblings({ resumed: NOW - age, exit: [OLD] });
      expect((await t.prune()).ids.includes(t.target)).toBe(pruned);
    });
    test(`newest session.exit ${label}`, async () => {
      const t = withSiblings({ exit: [NOW - age] });
      expect((await t.prune()).ids.includes(t.target)).toBe(pruned);
    });
  }

  test("a null resumed_at and a row without session.exit count as old", async () => {
    const t = setup();
    const target = t.session();
    t.session({ started_at: OLD - DAY });
    t.session({ started_at: OLD + DAY });
    expect((await t.prune()).ids).toContain(target);
  });

  test("a row with exit events 3 and 30 days old is kept", async () => {
    const t = withSiblings({ exit: [NOW - 30 * DAY, NOW - 3 * DAY] });
    expect((await t.prune()).ids).not.toContain(t.target);
  });

  const live: SessionRow["status"][] = ["running", "waiting-in-hook"];
  for (const status of live) {
    test(`${status} rows are kept`, async () => {
      const t = withSiblings({ status });
      expect((await t.prune()).ids).not.toContain(t.target);
    });
  }
});

describe("newest rules", () => {
  test("newest of its name but not newest engineer row of its card is kept", async () => {
    const t = setup();
    const target = t.session({ name: "eng:A-1-x", started_at: OLD });
    t.session({ name: "eng:A-1", started_at: OLD + DAY });
    expect((await t.prune()).ids).not.toContain(target);
  });

  test("newest engineer row of its card but not newest of its name is kept", async () => {
    const t = setup();
    const target = t.session({ name: "shared", started_at: OLD });
    t.session({ name: "shared", role: "tl", card_id: null, started_at: OLD + DAY });
    expect((await t.prune()).ids).not.toContain(target);
  });

  test("a row with newer siblings in both groups is returned", async () => {
    const t = setup();
    const target = t.session({ started_at: OLD });
    t.session({ started_at: OLD + DAY });
    expect((await t.prune()).ids).toEqual([target]);
  });

  test("tied newest rows of a name are kept", async () => {
    const t = setup();
    const a = t.session({ role: "tl", card_id: null, name: "tl:p" });
    const b = t.session({ role: "tl", card_id: null, name: "tl:p" });
    const ids = (await t.prune()).ids;
    expect(ids).not.toContain(a);
    expect(ids).not.toContain(b);
  });

  test("tied newest engineer rows of a card are kept", async () => {
    const t = setup();
    const a = t.session({ name: "eng:A-1" });
    const b = t.session({ name: "eng:A-1-b" });
    t.session({ name: "eng:A-1", started_at: OLD - DAY });
    // a newer non-engineer row per name leaves only the card tie to protect a and b
    for (const name of ["eng:A-1", "eng:A-1-b"]) {
      t.session({ name, role: "tl", card_id: null, started_at: OLD + DAY });
    }
    const ids = (await t.prune()).ids;
    expect(ids).not.toContain(a);
    expect(ids).not.toContain(b);
  });
});

describe("worktrees", () => {
  const cases: [string, Dirt, boolean][] = [
    ["uncommitted changes", "changes", false],
    ["commits not on the default branch", "commits", false],
    ["a git failure", "fails", false],
    ["a clean worktree", "clean", true],
  ];
  for (const [label, state, pruned] of cases) {
    test(label, async () => {
      const t = withSiblings({});
      t.worktree("A-1", state);
      expect((await t.prune()).ids.includes(t.target)).toBe(pruned);
    });
  }

  test("no recorded worktree", async () => {
    const t = withSiblings({});
    expect((await t.prune()).ids).toContain(t.target);
  });

  const orders: [Dirt, Dirt][] = [
    ["clean", "changes"],
    ["changes", "clean"],
  ];
  for (const order of orders) {
    test(`two worktrees, ${order.join(" then ")}, keep the row`, async () => {
      const t = withSiblings({});
      t.worktree("A-1", order[0]);
      t.worktree("A-1", order[1], "w1");
      expect((await t.prune()).ids).not.toContain(t.target);
    });
  }
});

describe("reaper window", () => {
  for (const kind of ["card.done", "card.blocked"]) {
    test(`${kind} 1 hour old keeps the row`, async () => {
      const t = withSiblings({});
      t.event(kind, "A-1", HOUR);
      expect((await t.prune()).ids).not.toContain(t.target);
    });
    test(`${kind} 25 hours old returns the row`, async () => {
      const t = withSiblings({});
      t.event(kind, "A-1", 25 * HOUR);
      expect((await t.prune()).ids).toContain(t.target);
    });
  }
});

describe("card isolation", () => {
  function twoCards() {
    const t = setup();
    const rows = (card: string) => {
      const target = t.session({ name: `eng:${card}`, card_id: card, exit: [OLD] });
      t.session({ name: `eng:${card}`, card_id: card, started_at: OLD + DAY, exit: [OLD] });
      return target;
    };
    return { t, a: rows("A-1"), b: rows("B-1") };
  }

  test("a recent card.done of one card keeps only that card's row", async () => {
    const { t, b } = twoCards();
    t.event("card.done", "A-1", HOUR);
    expect((await t.prune()).ids).toEqual([b]);
  });

  for (const first of ["A-1", "B-1"]) {
    test(`a dirty worktree of one card keeps only that card's row (${first} first)`, async () => {
      const { t, b } = twoCards();
      const second = first === "A-1" ? "B-1" : "A-1";
      t.worktree(first, first === "A-1" ? "changes" : "clean");
      t.worktree(second, second === "A-1" ? "changes" : "clean");
      expect((await t.prune()).ids).toEqual([b]);
    });
  }
});

describe("purity", () => {
  test("the store is unchanged and git only reads", async () => {
    const t = withSiblings({});
    t.worktree("A-1", "clean");
    const snap = () =>
      JSON.stringify([t.store.listSessions(), t.store.listEvents(), t.store.listWorktrees()]);
    const before = snap();
    await t.prune();
    expect(snap()).toBe(before);
    expect(t.calls.length).toBeGreaterThan(0);
    const ref = "refs/(?:heads|remotes/origin)/[\\w./-]+";
    const readOnly = [
      /^-C \/[^ ]+ status --porcelain$/,
      new RegExp(`^rev-parse --verify --quiet ${ref}\\^\\{commit\\}$`),
      new RegExp(`^log --format=%h %s ${ref}\\.\\.${ref}$`),
    ];
    for (const args of t.calls) {
      expect(readOnly.some((re) => re.test(args.join(" ")))).toBe(true);
    }
  });
});

describe("executed delete", () => {
  test("deletes exactly the prunable rows and keeps the protected ones", async () => {
    const t = setup();
    const prunable = ["A-1", "B-1", "C-1"].map((c) => {
      const id = t.session({ name: `eng:${c}`, card_id: c, exit: [OLD] });
      t.session({ name: `eng:${c}`, card_id: c, started_at: OLD + DAY, exit: [OLD] });
      return id;
    });
    const sibling = (over: Spec) => t.session({ started_at: OLD + DAY, exit: [OLD], ...over });
    // newest of its name, but an Engineer row of card N-1 follows it
    const newestName = t.session({ name: "eng:N-1-x", card_id: "N-1", exit: [OLD] });
    const newerEngineer = sibling({ name: "eng:N-1", card_id: "N-1" });
    // newest Engineer row of card E-1, but a non-engineer row of its name follows it
    const newestEngineer = t.session({ name: "shared", card_id: "E-1", exit: [OLD] });
    const newerName = sibling({ name: "shared", role: "tl", card_id: null });
    // an unsaved worktree
    const dirty = t.session({ name: "eng:D-1", card_id: "D-1", exit: [OLD] });
    const dirtyNewer = sibling({ name: "eng:D-1", card_id: "D-1" });
    t.worktree("D-1", "changes");
    // young rows
    const young = t.session({ name: "eng:Y-1", card_id: "Y-1", started_at: NOW - 3 * DAY });
    const youngNewer = t.session({ name: "eng:Y-1", card_id: "Y-1", started_at: NOW - 2 * DAY });
    const protectedRows = [
      newestName,
      newerEngineer,
      newestEngineer,
      newerName,
      dirty,
      dirtyNewer,
      young,
      youngNewer,
    ];

    const { ids, olderThan } = await t.prune();
    expect(ids.length).toBeGreaterThan(0);
    expect([...ids].sort()).toEqual([...prunable].sort());
    expect(t.store.deleteSessions(ids, olderThan)).toBe(3);
    const left = t.store.listSessions().map((r) => r.session_id);
    for (const id of ids) expect(left).not.toContain(id);
    for (const id of protectedRows) expect(left).toContain(id);
  });
});
