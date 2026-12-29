/** The tick writes the open card ids of every project to each worker that takes Engineers. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import type { CardView, listCards } from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };
const connection: NonNullable<Config["connections"]>[string] = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};
const config: Config = {
  connections: { c: connection },
  projects: { alpha: { repo: "/a", connection: "c" }, beta: { repo: "/b", connection: "c" } },
  machines: { w1: { slots: 2, ssh, engineers: true, repos: {} } },
};

const STATES = ["Backlog", "Todo", "In Progress", "In Review", "Done"].map((name) => ({
  id: name,
  name,
}));
const card = (id: string, project: string, state: string): CardView => ({
  connection: "c",
  id: LinearId.parse(id),
  title: id,
  state,
  state_id: state,
  url: "",
  milestone: null,
  project,
  created_at: 0,
  kind: null,
  milestone_order: null,
  priority: 0,
  blocks: [],
});
const lister =
  (failing: string[]): typeof listCards =>
  async (_cache, open) => {
    const p = open.project ?? "";
    if (failing.includes(p)) return err({ kind: "unknown-project", project: p });
    return ok([
      card(`${p.toUpperCase()}-1`, p, "In Progress"),
      card(`${p.toUpperCase()}-2`, p, "Done"),
    ]);
  };

/** The real command of the rule, run in a temporary HOME so the write is the one a worker gets. */
async function rig() {
  const dir = tempDir();
  const home = join(dir, "home");
  mkdirSync(join(home, ".devd"), { recursive: true });
  const file = join(home, ".devd/open-cards.txt");
  const opened = Store.open(join(dir, "devd.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const writes: string[] = [];
  const ctx: TickCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: fakeFactory({ c: new FakeTracker(STATES) }).factory,
    store: opened.value,
    unlocked: (body) => body(),
    lockLost: null,
    life: {
      store: opened.value,
      clock: new FakeClock(1),
      runner: new StubRunner(),
      lockDir: dir,
      rolesDir: dir,
    },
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
          writeFileSync(file, text);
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
  const run = async (failing: string[]) => {
    const mod = await import("../../../src/tick/open-cards.ts").catch(() => null);
    expect(mod?.publishOpenCards).toBeDefined();
    await mod?.publishOpenCards(ctx, lister(failing));
  };
  return { file, home, writes, run };
}

describe("publishOpenCards", () => {
  test("writes the open ids of two projects, one per line, and no Done card", async () => {
    const r = await rig();
    await r.run([]);
    expect(readFileSync(r.file, "utf8")).toBe("ALPHA-1\nBETA-1\n");
  });

  test("a failed project read keeps the old file and its modification time", async () => {
    const r = await rig();
    writeFileSync(r.file, "OLD-1\n");
    const old = new Date(Date.UTC(2020, 0, 1));
    utimesSync(r.file, old, old);
    await r.run(["beta"]);
    expect(r.writes).toEqual([]);
    expect(readFileSync(r.file, "utf8")).toBe("OLD-1\n");
    expect(statSync(r.file).mtimeMs).toBe(old.getTime());
  });
});
