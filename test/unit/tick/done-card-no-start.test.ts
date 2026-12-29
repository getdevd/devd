/** The tick starts or resumes no session for a card that is Done. */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { fillSlots } from "../../../src/tick/finish.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const SID = "00000000-0000-4000-8000-0000000000d2";

/**
 * One card in `state`. The ready list was read while the card was Todo, so a Done card still
 * reaches the tick's start and resume choice, as a card moved to Done after the list does.
 */
async function world(state: "Todo" | "Done", withEngineer: boolean) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  // The retained worktree of the card sits under the repository path of the second machine.
  const w1Repo = join(dir, "w1", "p");
  const retained = join(w1Repo, ".devd", "worktrees", "A-1");
  // The files git keeps for a linked worktree: its `.git` file and the admin folder it names.
  const admin = join(w1Repo, ".git", "worktrees", "A-1");
  mkdirSync(admin, { recursive: true });
  mkdirSync(retained, { recursive: true });
  writeFileSync(join(w1Repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(admin, "HEAD"), "ref: refs/heads/card-a-1\n");
  writeFileSync(join(admin, "commondir"), "../..\n");
  writeFileSync(join(admin, "gitdir"), `${join(retained, ".git")}\n`);
  writeFileSync(join(retained, ".git"), `gitdir: ${admin}\n`);
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4 },
    w1: { slots: 9, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: [w1Repo] } },
  };
  const config: Config = {
    linear: { key_file: keyFile },
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r/p", connection: "c" } },
    tick: { auto_spawn: true },
    machines,
    maxEngineers: 4,
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  passTodoCards(fake, (f) => f(store));
  fake.put("A-1", "Todo", "card A-1");
  const listed = await fake.cardsInStates(["s-todo"]);
  if (state === "Done") {
    fake.put("A-1", "Done", "card A-1");
    fake.cardsInStates = async () => listed;
  }
  const local = new StubRunner();
  if (withEngineer) {
    // A Todo card is resumed only on its stored text, which carries the passed spec review.
    store.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "c",
      title: "card A-1",
      description: "",
      saved_at: START,
    });
    insertOpen(store, {
      session_id: SID,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: START,
    });
    store.recordSessionExit(SID, null);
  }
  const spawned: string[] = [];
  const life: LifecycleDeps = {
    store,
    clock,
    runner: withEngineer ? local : addLiveTl(store, ["p"], clock.now()),
    runnerFor: () => local,
    machines,
    maxEngineers: 4,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
  };
  const row = {
    project: "p",
    card_id: "A-1",
    machine: "hq",
    attention: "gone",
    exit_reason: null,
    blocked_reason: null,
    unread_count: 0,
  };
  const ctx: TickCtx = {
    config,
    tracker: fakeFactory({ c: fake }).factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ rows: withEngineer ? [row] : [] }),
        stderr: "",
      }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async (argv: readonly string[]) => {
        spawned.push(String(argv[3]));
        return { exitCode: 1, stdout: "", stderr: "devd spawn: refused: card A-1 is Done\n" };
      },
      worker: {
        live: async () =>
          ok({
            result: "ok",
            sessions: [],
            foreign: [],
            load1: 0,
            cores: 1,
            box: { n: 0, cap: 9 },
          }),
        stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  ctx.boxCounts = new Map();
  const retainedIsWorktree = existsSync(
    readFileSync(join(retained, ".git"), "utf8").slice(8).trim(),
  );
  return { store, ctx, local, spawned, retained: retainedIsWorktree };
}

describe("a Done card gets no start or resume from the tick", () => {
  test("a Todo card reaches spawn selection (control)", async () => {
    const w = await world("Todo", false);
    expect(w.retained).toBe(true);
    await fillSlots(w.ctx, "p");
    expect(w.spawned).toEqual(["A-1"]);
    w.store.close();
  });

  test("a Done card gets no spawn call and no tick.error", async () => {
    const w = await world("Done", false);
    expect(w.retained).toBe(true);
    for (let i = 0; i < 3; i++) {
      w.ctx.boxCounts = new Map();
      await fillSlots(w.ctx, "p");
    }
    expect(w.spawned).toEqual([]);
    expect(w.store.eventsOfKind("tick.error")).toHaveLength(0);
    w.store.close();
  });

  test("a card of a gone Engineer is resumed when open (control)", async () => {
    const w = await world("Todo", true);
    await produceRules("p", w.ctx);
    expect(w.local.resumes).toHaveLength(1);
    w.store.close();
  });

  test("a Done card of a gone Engineer gets no resume and no tick.error", async () => {
    const w = await world("Done", true);
    await produceRules("p", w.ctx);
    expect(w.local.resumes).toHaveLength(0);
    expect(w.spawned).toEqual([]);
    expect(w.store.eventsOfKind("tick.error")).toHaveLength(0);
    w.store.close();
  });
});
