import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { SlotCtx } from "../../../src/tick/finish.ts";
import { groomPass } from "../../../src/tick/groom.ts";
import { type GroomSeams, sha256 } from "../../../src/tick/groom-state.ts";
import { runGroomUnit } from "../../../src/tick/groom-unit.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeUnits, quiet } from "../../helpers/groom-units.ts";
import { passReadyCards } from "../../helpers/ready-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;
const TEXT = "## What\n\nDo it.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Check it.\n";
const FINDINGS = (n: number) =>
  `VERDICT: FAIL\n${Array.from({ length: n }, (_, i) => `- [high] finding ${i + 1}`).join("\n")}`;

const settle = (ctx: SlotCtx) => quiet(ctx, () => groomPass(ctx, "p"));

function rig(goalAt: number | null) {
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  passReadyCards(store, fake, "Todo");
  const { factory } = fakeFactory({ c: fake });
  fake.put("A-1", "Backlog", "card A-1", TEXT, {
    projectId: "P1",
    milestone: "M1",
    milestoneOrder: 1,
    rank: 1,
  });
  const config: Config = {
    connections: { c: CONN },
    projects: { p: { repo: "/r", connection: "c" } },
    tick: { ready_floor: 2 },
  };
  store.insertSession({
    session_id: "id-p",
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
  const classified: string[] = [];
  const written: string[] = [];
  const groom: GroomSeams = {
    review: async (card) => ({
      kind: "FAIL",
      round: 1,
      findings: FINDINGS(5),
      sha: sha256(fake.descriptions.get(card) ?? ""),
    }),
    classify: async (finding) => {
      classified.push(finding);
      return {
        ok: true,
        twoGoals: false,
        goalQuestion: goalAt !== null && finding.includes(`finding ${goalAt}`),
        usage: { input_tokens: 10, output_tokens: 2, cost_usd: 0.5 },
      };
    },
    write: async (input) => {
      written.push(input.text);
      return { ok: false, reason: "no writer" };
    },
    readFile: async () => null,
  };
  const ctx: SlotCtx = {
    config,
    env: { K: "k", HOME: dir },
    tracker: factory,
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    seams: { spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    failed: false,
    tally: newTally(),
    groom,
    groomUnits: fakeUnits((dir) => runGroomUnit(dir, groom)),
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  return { ctx, store, classified, written };
}

describe("the groom classifies each finding", () => {
  test("a goal question among five findings gives one record to the TL and no writer call", async () => {
    const w = rig(3);
    await settle(w.ctx);
    expect(w.classified).toHaveLength(5);
    expect(w.written).toEqual([]);
    const exits = w.store.eventsOfKind("groom.exit");
    expect(exits).toHaveLength(1);
    const msg = w.store.getMessage(Number(exits[0]?.data.message));
    expect(msg?.to_addr).toBe("tl:p");
    expect(msg?.text).toContain("question about the card's goal");
    expect(msg?.text).not.toContain("only open finding");
    const spend = w.store.eventsOfKind("groom.spend");
    expect(spend).toHaveLength(1);
    expect(spend[0]?.data).toMatchObject({
      classifies: 5,
      input_tokens: 50,
      output_tokens: 10,
      cost_usd: 2.5,
    });
  });

  test("five findings with no goal question reach the writer", async () => {
    const w = rig(null);
    await settle(w.ctx);
    expect(w.classified).toHaveLength(5);
    expect(w.written.length).toBeGreaterThan(0);
    expect(w.store.eventsOfKind("groom.exit")).toHaveLength(0);
  });
});
