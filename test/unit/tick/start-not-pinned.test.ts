/** One loaded worker does not limit a start to another worker: the spawn places the job itself. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { fillSlots, type SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const START = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const OK = { exitCode: 0, stdout: "", stderr: "" };
const ssh = { host: "h", user: "u", key: "/k" };
const machines = (): Config["machines"] => ({
  hq: { slots: 4, engineers: false },
  w1: { slots: 3, ssh, repos: { p: ["/w1/p"] } },
  w2: { slots: 3, ssh, repos: { p: ["/w2/p"] } },
});
const load = (store: Store, machine: string, high: boolean) =>
  store.appendEvent("machine.load-read", { machine, load1: high ? 9 : 0.1, cores: 4 });

const NEEDS =
  "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: local | tools: tool-sqlite3 | output: ~/.devd/proofs/b.txt | assert: Read.\n    * actor: verifier\n    * tools: tool-sqlite3\n    * output: ~/.devd/proofs/b.txt\n";

/** The arguments of the one verifier start, with w1 loaded and w2 good; `needs`: only w2 has sqlite3. */
async function verifierStart(needs: boolean): Promise<string[]> {
  const v = world();
  v.ctx.config.machines = machines();
  if (needs) {
    v.store.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "c",
      title: "T",
      description: NEEDS,
      saved_at: 2,
    });
    for (const machine of ["hq", "w1", "w2"])
      v.store.appendEvent("machine.capabilities", {
        machine,
        values: { browser: "true", "tool-sqlite3": machine === "w2" ? "true" : "false" },
        projects: { p: {} },
      });
  }
  load(v.store, "w1", true);
  load(v.store, "w2", false);
  v.engineer();
  v.land(C1);
  await v.run();
  expect(v.spawned).toHaveLength(1);
  return v.spawned[0] ?? [];
}

/** An Engineer start by the tick: one `fillSlots` pass over one ready card. */
function engineerWorld() {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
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
    projects: { p: { repo: "/r/p", connection: "c" } },
    tick: { auto_spawn: true },
    machines: machines(),
  };
  const clock = new FakeClock(START);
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
    handle: "tl-p",
    cwd: "/unused",
    status: "running",
    started_at: START,
    secret_hash: "a".repeat(64),
  });
  const fake = new FakeTracker(STATES);
  fake.put("A-1", "Todo", "card A-1");
  store.addSpecReview({
    card_id: "A-1",
    round: 1,
    verdict: "PASS",
    reply: "",
    draft_sha256: "0".repeat(64),
    draft: null,
  });
  seedSpecState(store, "A-1", "PASS");
  const runner: SessionRunner = new StubRunner();
  runner.probeLive = async () => ok(true);
  const spawned: string[][] = [];
  const { factory } = fakeFactory({ c: fake });
  const ctx = (): SlotCtx => ({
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
        spawned.push([...argv]);
        return OK;
      },
    },
    tell: async () => OK,
  });
  return { store, spawned, pass: () => fillSlots(ctx(), "p") };
}

describe("a start is not pinned to one worker", () => {
  test("C1: a loaded w1 and a good w2 start the Engineer with no --machine", async () => {
    const w = engineerWorld();
    load(w.store, "w1", true);
    load(w.store, "w2", false);
    await w.pass();
    expect(w.spawned).toHaveLength(1);
    expect(w.spawned[0]).not.toContain("--machine");
  });

  test("C2: a fleet verifier with no needs has no --machine", async () => {
    const argv = await verifierStart(false);
    expect(argv).not.toContain("--machine");
  });

  test("C2: a verifier whose needs only w2 meets is started with --machine w2", async () => {
    const argv = await verifierStart(true);
    expect(argv.slice(argv.indexOf("--machine"), argv.indexOf("--machine") + 2)).toEqual([
      "--machine",
      "w2",
    ]);
  });

  test("C3: both workers loaded: no spawn in 3 passes, one job.deferred with reason load", async () => {
    const w = engineerWorld();
    load(w.store, "w1", true);
    load(w.store, "w2", true);
    for (let i = 0; i < 3; i++) await w.pass();
    expect(w.spawned).toHaveLength(0);
    const deferred = w.store.eventsOfKind("job.deferred");
    expect(deferred).toHaveLength(1);
    expect(deferred[0]?.data.reason).toBe("load");
  });
});
