/** A card that no machine fits waits, and the TL hears of it once in total. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { placementOf } from "../../../src/sessions/spawn.ts";
import { fillSlots, type SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeWorker } from "../../helpers/fake-worker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { passTodoCards, seedSpecState } from "../../helpers/spec-pass.ts";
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
  const tells: string[][] = [];
  addLiveTl(store, ["p"], clock.now(), runner);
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
      spawn: async (argv: readonly string[]) => {
        const card = String(argv[3]);
        const placed = placementOf(
          {
            project: "p",
            repoKey: "acmeco",
            noHq: true,
            target: { role: "engineer", card: LinearId.parse(card) },
          },
          { store, machines, worker: fakeWorker([]) },
          new Set(["w1"]),
        );
        if (!placed.ok)
          return {
            exitCode: 1,
            stdout: "",
            stderr: `devd spawn: refused ${placed.error.code}: ${placed.error.detail}\n`,
          };
        spawned.push(card);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
    tell: async (argv) => {
      tells.push([...argv]);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  return { store, ctx, spawned, tells };
}

test("a card that names a need no machine has waits, and the TL gets one blocker and no message in five ticks", async () => {
  const w = world({ slots: 2, clones: ["/c/one"], ready: 1 });
  // A base without machine needs fails here by assertion, not by a TypeError.
  expect(typeof w.store.addMachineNeed).toBe("function");
  w.store.addMachineNeed("ocr", "install-ocr", "check-ocr", "all", true);
  w.store.saveCardText({
    card_id: LinearId.parse("B-1"),
    connection: "c",
    title: "T",
    description: "tools: ocr\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Works.\n",
    saved_at: 1,
  });
  seedSpecState(w.store, "B-1", "PASS");
  for (let i = 0; i < 5; i++) await fillSlots(w.ctx, "p");
  expect(w.spawned).toEqual([]);
  expect(w.tells.filter((t) => t[1] === "tl:p")).toEqual([]);
  const held = w.store.listBlockers();
  expect(held).toHaveLength(1);
  expect(held[0]?.owner).toBe("tl:p");
  expect(held[0]?.detail).toContain("lacks ocr");
  // Once a machine has the need, the same card starts.
  w.store.recordMachineCheck("w1", "ocr", true);
  await fillSlots(w.ctx, "p");
  expect(w.spawned).toEqual(["B-1"]);
});
