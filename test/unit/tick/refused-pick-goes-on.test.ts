/** A refused pick does not end the pass: the next candidate starts, unless the refusal is a limit. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { fillSlots, type SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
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
      d: {
        kind: "linear",
        workspace: "w",
        team: "Q",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: {
      p: { repo: "/r", connection: "c", repos: { acmeco: { path: "/r/acmeco" } } },
      q: { repo: "/rq", connection: "d", repos: { acmeco: { path: "/rq/acmeco" } } },
    },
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
  const other = new FakeTracker(STATES);
  passTodoCards(other, (f) => f(store));
  const { factory } = fakeFactory({ c: fake, d: other });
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
  const attempts: string[] = [];
  const refusals = new Map<string, string>();
  const tells: string[][] = [];
  addLiveTl(store, ["p", "q"], clock.now(), runner);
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
        attempts.push(card);
        const refusal = refusals.get(card);
        if (refusal !== undefined) return { exitCode: 1, stdout: "", stderr: `${refusal}\n` };
        spawned.push(card);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
    tell: async (argv) => {
      tells.push([...argv]);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  return { store, ctx, other, spawned, attempts, refusals, tells };
}

const STOPPED = "devd spawn: refused: project project-demo is stopped; resume its TL first";

const notStarted = (w: ReturnType<typeof world>, card: string) =>
  w.store
    .listEvents()
    .filter((e) => e.kind === "tick.not-started" && e.data.card === card)
    .map((e) => e.data.reason);

test("a generic refusal of the first candidate starts the next one in the same pass", async () => {
  const w = world({ slots: 3, clones: ["/c/one"], ready: 2 });
  w.refusals.set("B-1", STOPPED);
  await fillSlots(w.ctx, "p");
  expect(w.attempts).toEqual(["B-1", "B-2"]);
  expect(w.spawned).toEqual(["B-2"]);
  expect(notStarted(w, "B-1")).toEqual([STOPPED]);
});

test("a machine, slot or budget refusal still ends the pass", async () => {
  const w = world({ slots: 3, clones: ["/c/one"], ready: 2 });
  w.refusals.set("B-1", "devd spawn: refused: engineer cap 4 reached");
  await fillSlots(w.ctx, "p");
  expect(w.attempts).toEqual(["B-1"]);
  expect(w.spawned).toEqual([]);
});

test("a stopped project's refused card does not end the start for another project", async () => {
  const w = world({ slots: 3, clones: ["/c/one"], ready: 1 });
  w.other.put("Q-1", "Todo", "running project");
  w.refusals.set("B-1", STOPPED);
  await fillSlots(w.ctx, "p");
  await fillSlots(w.ctx, "q");
  expect(w.attempts).toEqual(["B-1", "Q-1"]);
  expect(w.spawned).toEqual(["Q-1"]);
  expect(notStarted(w, "B-1")).toEqual([STOPPED]);
});
