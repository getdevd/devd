/** The landed-worktree sweep holds the sessions lock for one step at a time. */
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { acquireLock, LOCK_POLL_MS } from "../../../src/core/locks.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { sessionsLock } from "../../../src/sessions/spawn.ts";
import { removeLandedWorktrees } from "../../../src/sessions/worktrees.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARDS = ["A-1", "A-2", "A-3"];
const TIP = "a".repeat(40);

/**
 * A clock whose sleeps give other tasks a turn, so a waiter that polls gets between two steps.
 * The pause of the sweep (one lock poll interval or more) gives three turns.
 */
class PacedClock extends FakeClock {
  override async sleep(ms: number): Promise<void> {
    const turns = ms >= LOCK_POLL_MS ? 3 : 1;
    for (let i = 0; i < turns; i++) await new Promise<void>((r) => setImmediate(r));
    this.advance(ms);
  }
}

function setup() {
  const clock = new PacedClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const lockDir = join(tempDir(), "locks");
  const paths: Record<string, string> = {};
  for (const [i, card] of CARDS.entries()) {
    paths[card] = join(tempDir(), ".devd", "worktrees", card);
    mkdirSync(paths[card] ?? "", { recursive: true });
    store.upsertCard({
      card_id: CardId.parse(card),
      repo: "r",
      card_class: null,
      spawn_time: 1,
      merge_time: 1_000,
      wall_time_ms: null,
      input_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      output_tokens: null,
    });
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse(card),
      title: "t",
      state_id: "s",
      state_name: "Done",
      url: "",
      refreshed_at: 1,
    });
    store.insertSession({
      session_id: `00000000-0000-4000-8000-00000000000${i}`,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "gone",
      started_at: 1,
    });
    store.recordWorktree({
      card_id: card,
      machine: "hq",
      path: paths[card] ?? "",
      branch: `devd/${card}`,
      created_at: 1,
    });
  }
  return { clock, store, lockDir, paths };
}

type Run = {
  /** What happened, in order: `read:A-1`, `remove:A-1`, `waiter`. */
  readonly log: string[];
  /** Whether the lock was held at each read of a worktree status. */
  readonly heldAtRead: boolean[];
  readonly warnings: string[];
  readonly removed: string[];
  readonly paths: Record<string, string>;
  readonly store: Store;
};

async function run(onRead: (card: string, t: ReturnType<typeof setup>) => void = () => {}) {
  const t = setup();
  const { clock, store, lockDir, paths } = t;
  const log: string[] = [];
  const heldAtRead: boolean[] = [];
  let waiter: Promise<void> | undefined;
  const cardOf = (args: readonly string[]) =>
    CARDS.find((c) => args.some((a) => a === paths[c] || a === `devd/${c}`));
  const git: GitRunner = async ({ args }) => {
    const card = cardOf(args);
    const done = { exitCode: 0, stdout: "", stderr: "" };
    if (card !== undefined && args.includes("status")) {
      const probe = await acquireLock(join(lockDir, "spawn.lock"), { timeoutMs: 0 }, { clock });
      heldAtRead.push(!probe.ok);
      if (probe.ok) probe.value.release();
      log.push(`read:${card}`);
      onRead(card, t);
    }
    if (card !== undefined && args[0] === "worktree" && args.includes("remove")) {
      log.push(`remove:${card}`);
      // A start asks for the lock while the first removal runs.
      waiter ??= (async () => {
        const got = await acquireLock(
          join(lockDir, "spawn.lock"),
          // hygiene-allow real-deadline: the clock is virtual, so the bound costs no real time.
          { timeoutMs: 600_000, pollMs: 1 },
          { clock },
        );
        if (got.ok) {
          log.push("waiter");
          got.value.release();
        }
      })();
    }
    if (args[0] === "rev-parse" && args.length === 2) return ok({ ...done, stdout: `${TIP}\n` });
    if (args[0] === "ls-remote") return ok({ ...done, stdout: `${TIP}\trefs/heads/x\n` });
    return ok(done);
  };
  const res = await removeLandedWorktrees({ store, git, clock, lockDir, transport: undefined });
  await waiter;
  return { log, heldAtRead, ...res, paths, store } satisfies Run;
}

describe("the landed sweep lock", () => {
  test("a waiting caller gets the lock before the second removal", async () => {
    const r = await run();
    expect(r.removed).toEqual(CARDS);
    const waiter = r.log.indexOf("waiter");
    expect(waiter).toBeGreaterThan(r.log.indexOf("remove:A-1"));
    expect(waiter).toBeLessThan(r.log.indexOf("remove:A-2"));
  });

  test("the lock is free while the sweep reads a worktree", async () => {
    const r = await run();
    expect(r.heldAtRead).toHaveLength(3);
    expect(r.heldAtRead.every((held) => !held)).toBe(true);
  });

  test("a card whose Engineer starts after the read keeps its worktree", async () => {
    const r = await run((card, t) => {
      if (card !== "A-2") return;
      t.store.insertSession({
        session_id: "00000000-0000-4000-8000-0000000000ff",
        name: "eng:A-2:again",
        role: "engineer",
        card_id: "A-2",
        project: "p",
        machine: "hq",
        runtime: "claude",
        handle: "h2",
        cwd: "/w",
        status: "running",
        started_at: 2,
      });
    });
    expect(r.removed).toEqual(["A-1", "A-3"]);
    expect(r.log).not.toContain("remove:A-2");
    expect(r.store.listWorktrees().map((w) => w.card_id)).toEqual(["A-2"]);
  });

  test("a lock that cannot be taken ends the sweep with one warning", async () => {
    const t = setup();
    const clock = new FakeClock(5_000);
    const held = await sessionsLock({ lockDir: t.lockDir, clock }, 0);
    if (!held.ok) throw new Error(held.error);
    const git: GitRunner = async () => ok({ exitCode: 0, stdout: "", stderr: "" });
    const res = await removeLandedWorktrees({
      store: t.store,
      git,
      clock,
      lockDir: t.lockDir,
      transport: undefined,
    });
    held.value.release();
    expect(res.removed).toEqual([]);
    expect(res.warnings.filter((w) => w.startsWith("worktrees not cleaned"))).toHaveLength(1);
  });
});
