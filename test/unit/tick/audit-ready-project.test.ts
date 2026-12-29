/** The ready-no-engineer finding names the project and the card of the tracker that found it. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { setBareIdCompat } from "../../../src/core/card-namespaces.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { type AuditCtx, runAudit } from "../../../src/tick/audit.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { GROOMED } from "../../helpers/tl-wake-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

beforeAll(() => setBareIdCompat(false));
afterAll(() => setBareIdCompat(true));

const START = 1_800_000_000_000;
const MIN = 60_000;
const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const SPEC = {
  ready: "Todo",
  in_progress: "In Progress",
  in_review: "In Review",
  done: "Done",
};

/** Two projects on two trackers that both hold AGX-150: Backlog in `backlog`, Todo in `ready`. */
async function run(secondFirst: boolean) {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const one = new FakeTracker(STATES);
  const two = new FakeTracker(STATES);
  one.put("AGX-150", "Backlog", "t", GROOMED);
  two.put("AGX-150", "Todo", "t", GROOMED);
  const { factory } = fakeFactory({ c1: one, c2: two });
  const key = "w2_AGX-150";
  store.addSpecReview({
    card_id: key,
    round: 1,
    verdict: "PASS",
    reply: "",
    draft_sha256: createHash("sha256").update(GROOMED).digest("hex"),
    draft: null,
  });
  seedSpecState(store, key, "PASS", GROOMED);
  const connection = (workspace: string) => ({
    kind: "linear",
    workspace,
    team: "AGX",
    api_key_env: "KEY",
    states: SPEC,
  });
  const first = ["first", { repo: "/r/one", connection: "c1" }];
  const second = ["second", { repo: "/r/two", connection: "c2" }];
  store.insertSession({
    session_id: "00000000-0000-4000-8000-0000000000a1",
    name: "tl:second",
    role: "tl",
    card_id: null,
    project: "second",
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: START,
  });
  const ctx: AuditCtx = {
    store,
    env: { HOME: tempDir(), KEY: "k" },
    tracker: factory,
    config: Config.parse({
      connections: { c1: connection("w1"), c2: connection("w2") },
      projects: Object.fromEntries(secondFirst ? [second, first] : [first, second]),
      tick: { auto_spawn: true, triage: { daily_cap: 0 } },
    }),
    life: { clock, runner: new StubRunner(), store, lockDir: tempDir(), rolesDir: tempDir() },
    tally: newTally(),
    failed: false,
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  await runAudit(ctx);
  clock.advance(11 * MIN);
  const found = (await runAudit(ctx)).filter((f) => f.kind === "ready-no-engineer");
  store.close();
  return found;
}

for (const secondFirst of [false, true]) {
  test(`one finding names the second project and its qualified card (second first: ${secondFirst})`, async () => {
    const found = await run(secondFirst);
    expect(found.map((f) => [f.owner, f.projects, f.card])).toEqual([
      ["tl:second", ["second"], "w2_AGX-150"],
    ]);
  });
}
