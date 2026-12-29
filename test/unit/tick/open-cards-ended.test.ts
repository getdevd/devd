/** The open list holds no card that devd's own state shows as ended, whatever the tracker lists. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { publishOpenCards } from "../../../src/tick/open-cards.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import type { CardView, listCards } from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };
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
  projects: { alpha: { repo: "/a", connection: "c" } },
  machines: { w1: { slots: 2, ssh, engineers: true, repos: {} } },
};
const STATES = ["Todo", "In Progress", "In Review", "Done"].map((name) => ({ id: name, name }));
const card = (id: string, state: string): CardView => ({
  connection: "c",
  id: LinearId.parse(id),
  title: id,
  state,
  state_id: state,
  url: "",
  milestone: null,
  project: "alpha",
  created_at: 0,
  kind: null,
  milestone_order: null,
  priority: 0,
  blocks: [],
});

test("a card that devd ended is left out of the open list; a reopened or tracker-only one is not", async () => {
  const dir = tempDir();
  const opened = Store.open(join(dir, "devd.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.appendEvent("card.done", { card: "A-1" });
  store.appendEvent("card.moved", { card: "A-2", state: "canceled" });
  store.appendEvent("card.done", { card: "A-3" });
  store.appendEvent("card.moved", { card: "A-3", state: "in_progress" });
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const writes: string[] = [];
  const ctx: TickCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: fakeFactory({ c: new FakeTracker(STATES) }).factory,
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
        publishOpenCards: async (_alias, text) => {
          writes.push(text);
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
  const lister: typeof listCards = async () =>
    ok([
      card("A-1", "In Review"),
      card("A-2", "In Progress"),
      card("A-3", "In Progress"),
      card("A-4", "In Progress"),
    ]);
  await publishOpenCards(ctx, lister);
  expect(writes).toEqual(["A-3\nA-4\n"]);
});
