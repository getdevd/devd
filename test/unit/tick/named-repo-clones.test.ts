/** The slot fill starts one Engineer per free clone of a named repository. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { placementOf } from "../../../src/sessions/spawn.ts";
import { fillSlots, type SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeWorker } from "../../helpers/fake-worker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** A worker with `slots` slots and `clones` clones of the named repository; one Engineer runs in the first. */
function world(o: { slots: number; clones: string[]; ready: number }) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4 },
    w1: { slots: o.slots, ssh: { host: "h", user: "u", key: "/k" }, repos: { acmeco: o.clones } },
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
    projects: { p: { repo: "/r", connection: "c", repos: { acmeco: { path: "/r/acmeco" } } } },
    tick: { auto_spawn: true },
    machines,
    maxEngineers: 4,
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  passTodoCards(fake, (f) => f(store));
  const { factory } = fakeFactory({ c: fake });
  const runner = new StubRunner();
  const add = (
    n: number,
    card: string,
    clone: string,
    status: "running" | "gone",
    name = `eng:${card}`,
  ) => {
    store.insertSession({
      session_id: `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`,
      name,
      role: "engineer",
      card_id: card,
      project: "p",
      repo_key: "acmeco",
      clone_root: clone,
      machine: "w1",
      runtime: "fake",
      handle: "h",
      cwd: `${clone}/.devd/worktrees/${card}`,
      status: "running",
      started_at: START,
    });
    const id = `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
    if (status === "gone") store.recordSessionExit(id, null);
    else runner.status_.set(id, "running");
  };
  add(1, "R-1", o.clones[0] ?? "", "running");
  for (let i = 0; i < o.ready; i++) {
    const card = `B-${i + 1}`;
    fake.put(card, "Todo", `ready ${i + 1}`);
    // An earlier, finished session of the card records which repository it uses.
    add(10 + i, card, "/old", "gone", `prev:${card}`);
  }
  const spawned: string[] = [];
  addLiveTl(store, ["p"], clock.now(), runner);
  let next = 20;
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: factory,
    store,
    life: { clock, runner },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: newTally(),
    seams: {
      // Places the Engineer as `devd spawn` does, then records its row.
      spawn: async (argv: readonly string[]) => {
        const card = String(argv[3]);
        const placed = placementOf(
          { project: "p", repoKey: "acmeco", noHq: true },
          { store, machines, worker: fakeWorker([]) },
          new Set(["w1"]),
        );
        if (!placed.ok)
          return {
            exitCode: 1,
            stdout: "",
            stderr: `devd spawn: refused no-free-machine: ${placed.error.detail}\n`,
          };
        spawned.push(card);
        add(next++, card, placed.value.repoPath ?? "", "running");
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  const tick = async () => {
    await fillSlots(ctx, "p");
    return spawned;
  };
  const clones = () =>
    store
      .liveSessions()
      .filter((r) => r.repo_key === "acmeco")
      .map((r) => r.clone_root);
  return { tick, clones };
}

test("a second ready card starts in the free clone while the first Engineer runs", async () => {
  const w = world({ slots: 2, clones: ["/c/one", "/c/two"], ready: 1 });
  expect(await w.tick()).toEqual(["B-1"]);
  expect(w.clones()).toEqual(["/c/one", "/c/two"]);
});

test("two ready cards and two free slots start both in one pass, never above the slots", async () => {
  const w = world({ slots: 3, clones: ["/c/one", "/c/two"], ready: 2 });
  expect(await w.tick()).toHaveLength(2);
  expect(w.clones()).toHaveLength(3);
});

test("a free clone with no free slot starts no card", async () => {
  const w = world({ slots: 1, clones: ["/c/one", "/c/two"], ready: 1 });
  expect(await w.tick()).toEqual([]);
});
