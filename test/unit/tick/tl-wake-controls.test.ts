import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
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

function world(slots = 1) {
  const dir = tempDir();
  mkdirSync(dir, { recursive: true });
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
      w1: { slots, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
    },
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "tl-p",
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
  store.setIdleSince("tl-p", NOW - 120_000);
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const told: string[][] = [];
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
    tell: async (argv: readonly string[]) => {
      told.push([...argv]);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  const session = (
    id: string,
    card: string | null,
    machine: string,
    status: "gone" | "running",
    at: number,
  ) => {
    store.insertSession({
      session_id: id,
      name: card === null ? `eng:${id}` : `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine,
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status,
      started_at: at,
    });
    if (status === "gone") store.appendEvent("session.exit", { session: id, at: NOW + at });
  };
  return { ctx, fake, told, session, store, clock };
}

const GROOM = (card: string) =>
  `devd tick: worker w1 has a free slot and ${card} needs grooming: it has no passed spec review. Groom it, or park it with the reason so the tick stops naming it: devd card park ${card} --reason "<why>".`;

describe("wakeIdleTl after operator controls", () => {
  test("ended control sessions leave a free slot that wakes grooming", async () => {
    const { wakeIdleTl } = await import("../../../src/tick/tl-wake.ts");
    const w = world();
    w.session("ctl-1", null, "w1", "gone", 2);
    w.session("ctl-2", "A-9", "w1", "gone", 3);
    w.fake.put("A-1", "Backlog", "one", "", M1);
    await wakeIdleTl(w.ctx, "p", []);
    expect(w.told.map((t) => t[2])).toEqual([GROOM("A-1")]);
  });

  test("a suppressed held card does not mask the Backlog card", async () => {
    const { wakeIdleTl } = await import("../../../src/tick/tl-wake.ts");
    const w = world();
    w.fake.put("A-5", "In Progress", "held", "");
    w.session("held-1", "A-5", "w1", "gone", 2);
    w.fake.put("A-1", "Backlog", "one", "", M1);
    w.store.appendEvent("tick.act", {
      key: "tlwake:p:A-5:w1",
      attempt: "x",
      card: "A-5",
      session: null,
      action: "tlwake",
      at: NOW - 60_000,
    });
    await wakeIdleTl(w.ctx, "p", []);
    expect(w.told.map((t) => t[2])).toEqual([GROOM("A-1")]);
  });

  test("the held card is named first, then the Backlog card on the next pass", async () => {
    const { wakeIdleTl } = await import("../../../src/tick/tl-wake.ts");
    const w = world();
    w.fake.put("A-5", "In Progress", "held", "");
    w.session("held-1", "A-5", "w1", "gone", 2);
    w.fake.put("A-1", "Backlog", "one", "", M1);
    await wakeIdleTl(w.ctx, "p", []);
    await wakeIdleTl(w.ctx, "p", []);
    const texts = w.told.map((t) => t[2]);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain("A-5 stopped");
    expect(texts[1]).toBe(GROOM("A-1"));
  });

  test("several held cards do not starve the Backlog card across repeated passes", async () => {
    const { wakeIdleTl } = await import("../../../src/tick/tl-wake.ts");
    const w = world();
    for (const [n, c] of ["A-5", "A-6", "A-7"].entries()) {
      w.fake.put(c, "In Progress", "held", "");
      w.session(`held-${n}`, c, "w1", "gone", 2 + n);
    }
    w.fake.put("A-1", "Backlog", "one", "", M1);
    for (let i = 0; i < 6; i++) {
      await wakeIdleTl(w.ctx, "p", []);
      w.clock.advance(60_000);
    }
    expect(w.told.map((t) => t[2])).toContain(GROOM("A-1"));
    expect(w.told.length).toBe(4);
  });

  test("a project with no free slot sends no wake", async () => {
    const { wakeIdleTl } = await import("../../../src/tick/tl-wake.ts");
    const w = world(1);
    w.session("run-1", "A-6", "w1", "running", 2);
    w.fake.put("A-5", "In Progress", "held", "");
    w.session("held-1", "A-5", "w1", "gone", 3);
    w.fake.put("A-1", "Backlog", "one", "", M1);
    await wakeIdleTl(w.ctx, "p", []);
    expect(w.told).toEqual([]);
  });
});
