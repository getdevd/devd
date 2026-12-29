/**
 * The landed list also holds each card that devd's own state shows as ended (`card.done`, or a move to
 * done or canceled), whatever its project. The tracker's stage is not read.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { bareIdCompat, setBareIdCompat } from "../../../src/core/card-namespaces.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { publishLandedCards } from "../../../src/tick/landed-cards.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };

let was = false;
beforeEach(() => {
  was = bareIdCompat();
  setBareIdCompat(false);
});
afterEach(() => setBareIdCompat(was));

const STATES = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const linear = (workspace: string, team: string) =>
  ({ kind: "linear", workspace, team, api_key_env: "K", states: STATES }) satisfies Connection;

function rig() {
  const dir = tempDir();
  const clock = new FakeClock(1_700_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const clock2 = (at: number) => clock.advance(at - clock.now());
  const ended = (card: string, at: number) => {
    clock2(at);
    store.appendEvent("card.done", { card });
  };
  ended("acme-ai_FRX-2040", 1_700_000_100_000);
  // A move to canceled ends a card; a move to in_progress after an end reopens it.
  clock2(1_700_000_200_000);
  store.appendEvent("card.moved", { card: "lower-workspace_MOX-9", state: "canceled" });
  ended("acme-ai_FRX-2041", 1_700_000_250_000);
  clock2(1_700_000_260_000);
  store.appendEvent("card.moved", { card: "acme-ai_FRX-2041", state: "in_progress" });
  // A card that only moved to in_review has not ended. A tracker row never ends a card.
  clock2(1_700_000_270_000);
  store.appendEvent("card.moved", { card: "acme-ai_FRX-5", state: "in_review" });
  store.upsertTrackerCard({
    connection: "acmeco",
    linear_id: LinearId.parse("FRX-6"),
    title: "t",
    state_id: "s",
    state_name: "Done",
    url: "u",
    refreshed_at: 1_700_000_280_000,
  });
  // A landed and ended card keeps its landing time; an ended card with a live session is left out.
  clock2(1_700_000_300_000);
  store.appendEvent("card.landed", { card: "acme-ai_FRX-7" });
  store.appendEvent("card.done", { card: "acme-ai_FRX-7" });
  clock2(1_700_000_310_000);
  store.appendEvent("card.done", { card: "acme-ai_FRX-8" });
  store.insertSession({
    session_id: "s-8",
    name: "eng:acme-ai_FRX-8",
    role: "engineer",
    card_id: "acme-ai_FRX-8",
    project: "p",
    machine: "w1",
    runtime: "fake",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  const config: Config = {
    connections: { acmeco: linear("acme-ai", "FRX"), personal: linear("lower-workspace", "MOX") },
    machines: { w1: { slots: 2, ssh, engineers: true, repos: {} } },
  };
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const writes: [string, string][] = [];
  const ctx: TickCtx = {
    config,
    env: { HOME: dir },
    tracker: fakeFactory({}).factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock: new FakeClock(1), runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: {
      scan: never,
      raiseCap: never,
      spawn: never,
      worker: {
        live: never,
        stopUnit: never,
        publishLandedCards: async (alias, text) => {
          writes.push([alias, text]);
          return true;
        },
      },
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  return { ctx, writes };
}

describe("publishLandedCards closed cards", () => {
  test("lists each card devd shows as ended, of any project, once, and no open, reopened, tracker-only or live card", async () => {
    const r = rig();
    await publishLandedCards(r.ctx);
    expect(r.writes).toHaveLength(1);
    const lines = (r.writes[0]?.[1] ?? "").split("\n").filter((l) => l !== "");
    expect(lines.sort()).toEqual(
      [
        "acme-ai_FRX-2040 1700000100",
        "acme-ai_FRX-7 1700000300",
        "lower-workspace_MOX-9 1700000200",
      ].sort(),
    );
  });
});
