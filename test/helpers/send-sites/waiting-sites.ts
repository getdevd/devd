/** The send sites of the waiting-Engineer wake: one idle turn, one pane episode. */
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { newTally, tickProject } from "../../../src/tick/pass.ts";
import { wakeWaitingEngineers } from "../../../src/tick/waiting-wake.ts";
import { StubRunner } from "../stub-runner.ts";
import { addSession, type Ran, type Site } from "./kit.ts";
import { fileStore, tickCtx } from "./tick-kit.ts";

const T0 = 1_800_000_000_000;
const RULE = "─".repeat(40);
const DONE = `⏺ The change is committed. Next: devd verify.\n\n${RULE}\n❯ \n${RULE}\n  ? for shortcuts`;

/** A pane of a finished turn, and a tool reading that says no tool runs. */
class PaneRunner extends StubRunner {
  override async pane() {
    return ok(DONE);
  }
  override async activity() {
    return ok({ quiet_s: 0, tool_running: false });
  }
}

/** Runs ticks at `seconds` after T0 for an Engineer whose idle turn started at `idleAt`. */
async function waitingRun(idleAt: number, seconds: readonly number[]): Promise<Ran> {
  const clock = new FakeClock(T0);
  const store = fileStore(clock);
  addSession(store, { n: 2, name: "em", role: "em", project: null, machine: "local" });
  addSession(store, { n: 1, name: "eng:A-1", card_id: "A-1", machine: "local", started_at: T0 });
  store.setIdleSince(addSessionId, idleAt);
  const runner = new PaneRunner();
  const ctx = tickCtx(store, clock, {
    config: Config.parse({ projects: { p: { repo: "/r/o/p" } }, tick: { waiting_wake_min: 5 } }),
    env: {},
    seams: {
      ...tickCtx(store, clock).seams,
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
      worker: {
        live: async () => {
          throw new Error("unexpected call");
        },
        stopUnit: async () => {
          throw new Error("unexpected call");
        },
        verifyLive: async () => ok({ result: "live", running: false }),
      },
    },
  });
  const life = {
    ...ctx.life,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    ensure: async () => ok(undefined),
  };
  const at = async (sec: number) => {
    clock.advance(T0 + sec * 1000 - clock.now());
    await tickProject("p", { ...ctx, life, tally: newTally() }, async (project, pass) => {
      await wakeWaitingEngineers(pass, project);
      return [];
    });
  };
  const after = store.maxMessageId();
  for (const s of seconds) await at(s);
  return { store, after };
}

const addSessionId = "00000000-0000-4000-8000-000000000001";

export const WAITING_SITES: Site[] = [
  {
    id: "tick/waiting-wake.ts:idleWake:idle-wake",
    rows: [{ kind: "idle-wake", to: "em", state: "pending" }],
    run: () => waitingRun(T0, [100, 100 + 300]),
  },
  {
    id: "tick/waiting-wake.ts:wakeIfDue:waiting-wake",
    rows: [{ kind: "waiting-wake", to: "em", state: "pending" }],
    // The idle deadline stays in the future, so only the pane wake can fire.
    run: () => waitingRun(T0 + 500_000, [100, 100 + 350]),
  },
];
