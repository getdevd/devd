/** The send site of the groom: the one record that ends it, to the TL or to the EM. */
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { SlotCtx } from "../../../src/tick/finish.ts";
import { groomPass } from "../../../src/tick/groom.ts";
import { type GroomReview, type GroomSeams, sha256 } from "../../../src/tick/groom-state.ts";
import { launchUnit, runGroomUnit } from "../../../src/tick/groom-unit.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../fake-tracker.ts";
import { fakeUnits } from "../groom-units.ts";
import { passReadyCards } from "../ready-pass.ts";
import { tempDir } from "../tmp.ts";
import { addSession, NOW, type Ran, type Row, type Site } from "./kit.ts";

const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];

const CARD = [
  "## What",
  "",
  "Do the thing.",
  "",
  "## Decided",
  "",
  "D1 | scope: src | topic: when | reason: it runs on a tick.",
  "",
  "## Acceptance criteria",
  "",
  "C1 | kind: unit | assert: The thing is done.",
  "C2 | kind: unit | assert: The other thing is done.",
  "",
].join("\n");

/** Three cards end one groom each: two goals, a capped review, and a question about the goal. */
async function exits(): Promise<Ran> {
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
    machines: { hq: { slots: 4 } },
    tick: { ready_floor: 2 },
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  addSession(store, { n: 1, name: "tl:p", role: "tl", card_id: null, project: "p" });
  const fake = new FakeTracker(STATES);
  passReadyCards(store, fake, "Todo");
  const { factory } = fakeFactory({ c: fake });
  for (const [i, id] of ["A-1", "A-2", "A-3"].entries())
    fake.put(id, "Backlog", `card ${id}`, CARD, {
      projectId: "P1",
      milestone: "M1",
      milestoneOrder: 1,
      rank: 1,
      priority: 2,
      createdAt: i + 1,
    });
  const findings: Record<string, string> = {
    "A-1": "- [high] two goals",
    "A-2": "capped",
    "A-3": "- [high] what is the goal?",
  };
  const groom: GroomSeams = {
    review: async (card): Promise<GroomReview> => {
      const text = fake.descriptions.get(card) ?? "";
      return findings[card] === "capped"
        ? { kind: "capped" }
        : { kind: "FAIL", round: 1, findings: findings[card] ?? "", sha: sha256(text) };
    },
    classify: async (text) => ({
      ok: true,
      twoGoals: text.includes("two goals"),
      goalQuestion: text.includes("the goal?"),
    }),
    write: async () => ({ ok: false, reason: "writer down" }),
    readFile: async () => null,
  };
  const units = fakeUnits((unitDir) => runGroomUnit(unitDir, groom));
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
    groom,
    groomUnits: units,
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  const after = store.maxMessageId();
  // Each groom needs a pass to start and a pass to apply each of its two units, the review and the kinds.
  for (let i = 0; i < 24; i++) {
    await groomPass(ctx, "p");
    await units.settle();
  }
  return { store, after };
}

/** Ten failed list queries in a row tell the owner once. */
function unitsQuery(): Ran {
  const dir = tempDir();
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const units = fakeUnits();
  units.fixed = null;
  const after = store.maxMessageId();
  const ctx = { env: { HOME: dir }, store, life: { clock }, groomUnits: units, config: {} };
  for (let i = 0; i < 10; i++)
    launchUnit(ctx, `devd-groom-q${i}`, "review", {
      project: "p",
      card: "A-1",
      phase: "review",
      findings: "",
    });
  return { store, after };
}

const pending = (kind: string, to: string): Row => ({ kind, to, state: "pending" });

export const GROOM_SITES: Site[] = [
  {
    id: "tick/groom.ts:exit:groom-exit-tl",
    rows: [
      pending("groom-exit-tl", "tl:p"),
      pending("groom-exit-tl", "tl:p"),
      pending("groom-exit-tl", "tl:p"),
    ],
    run: exits,
  },
  {
    id: "tick/groom-unit.ts:recordQuery:tick-error-run",
    rows: [pending("tick-error-run", "em")],
    run: unitsQuery,
  },
];
