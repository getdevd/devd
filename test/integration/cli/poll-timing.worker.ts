/**
 * One complete `devd poll` in its own process, against the home at argv[2]. Project `reads`
 * has a gone Engineer row for the card argv[3]; the tick reads that card from a fake tracker
 * whose read takes argv[4] fake milliseconds. The fake clock starts at argv[5].
 */
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";

const [home, card, ms, now] = Bun.argv.slice(2);
if (!home || !card || !ms || !now) throw new Error("usage: <home> <card> <ms> <now>");
const clock = new FakeClock(Number(now));
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** A tracker whose card read takes `ms` on the fake clock. */
class TimedTracker extends FakeTracker {
  override card(...args: Parameters<FakeTracker["card"]>) {
    clock.advance(Number(ms));
    return super.card(...args);
  }
}
const tracker = new TimedTracker(STATES);
tracker.put(card, "In Progress");
const { factory } = fakeFactory({ c: tracker });

const id = `00000000-0000-4000-8000-${card.replace(/\D/g, "").padStart(12, "0")}`;
const opened = Store.open(join(home, ".devd", "devd.db"), clock);
if (!opened.ok) throw new Error(opened.error.kind);
opened.value.insertSession({
  session_id: id,
  name: `eng:${card}`,
  role: "engineer",
  card_id: card,
  project: "reads",
  machine: "hq",
  runtime: "fake",
  handle: id,
  cwd: home,
  status: "running",
  started_at: 1_000,
});
opened.value.recordSessionExit(id, null);
// The card is In Review in devd's own stage: its gone Engineer is held, not resumed.
opened.value.setCardStage(card, "todo", "in_review", "seed", { connection: "c" });
opened.value.close();
const row = {
  project: "reads",
  card_id: card,
  machine: "hq",
  attention: "gone",
  unread_count: 0,
  exit_reason: null,
  blocked_reason: null,
};

const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
const deps: CliDeps = {
  clock,
  env: { HOME: home, K: "key" },
  cwd: "/nonexistent",
  out: () => {},
  err: (t) => process.stderr.write(t),
  which: (c) => (c === "claude" ? "/bin/claude" : null),
  probe: fakeProbe(),
  tracker: factory,
  reviewer: () => {
    throw new Error("no reviewer");
  },
  verifyResults: storedVerifyResults,
  runner: () => runner,
  git: gitRunner,
  codeHost: () => {
    throw new Error("no code host");
  },
  readStdin: async () => "",
  tick: {
    // The test setup's disk reading does not reach this process. The real one is under the tick's
    // 15 GiB line on the gate's 16 GiB tmpfs once a run has used 1 GiB, and the pass then logs no beat.
    freeBytes: () => 2 ** 40,
    seams: {
      scan: async (project) => ({
        exitCode: 0,
        stdout: JSON.stringify({ rows: project === "reads" ? [row] : [] }),
        stderr: "",
      }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      worker: {
        live: async () => ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 4 }),
        stopUnit: async () => ok({ result: "stopped", session_id: "x" }),
      },
    },
  },
};
const code = await main(["poll"], deps);
process.stdout.write(`exit ${code}\n`);
