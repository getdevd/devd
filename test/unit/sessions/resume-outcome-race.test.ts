/**
 * An outcome of a card never lands inside a restart of an Engineer of that card. The resume
 * holds the card lock from its read of the row until it is written, so an outcome sent while
 * the restart runs waits for that lock and is refused after its wait.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { OUTCOME_LOCK_WAIT_MS } from "../../../src/cli/hq-store.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import {
  type LifecycleDeps,
  recoverFor,
  resumeSessionLocked,
} from "../../../src/sessions/lifecycle.ts";
import type { SessionError, SessionRef } from "../../../src/sessions/runner.ts";
import { cardLock } from "../../../src/sessions/spawn.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000c1";
const CARD = "A-1";

/** A runner whose resume stops until the test lets it go on. */
class PausedRunner extends StubRunner {
  entered: Promise<void>;
  #enter = () => {};
  #go = () => {};
  readonly #gate: Promise<void>;

  constructor() {
    super();
    this.entered = new Promise((r) => {
      this.#enter = r;
    });
    this.#gate = new Promise((r) => {
      this.#go = r;
    });
  }

  override async resume(s: SessionRef): Promise<Result<void, SessionError>> {
    this.#enter();
    await this.#gate;
    return super.resume(s);
  }

  go(): void {
    this.#go();
  }
}

/** A gone Engineer of `A-1` (a crash) on HQ, its card known open, and an outcome sent through `devd hq-store`. */
function rig() {
  const home = homeWith({});
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  insertOpen(store, {
    session_id: ID,
    name: `eng:${CARD}`,
    role: "engineer",
    card_id: CARD,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: clock.now(),
  });
  store.recordSessionExit(ID, null);
  const runner = new PausedRunner();
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: {},
    clock,
    lockDir: join(home, ".devd", "locks"),
    rolesDir: tempDir(),
  };
  // The owner's done of the card: the caller check and the store accept it at any time.
  const outcome = (id: string) =>
    run(
      [
        "hq-store",
        "recordOutcome",
        JSON.stringify({
          outcome_id: id,
          card: CARD,
          session_id: null,
          attempt: null,
          form: "done",
          reason: "done",
          data: { card: CARD },
        }),
      ],
      { home, clock, env: {} },
    );
  const dones = () => store.eventsOfKind("card.done").length;
  return { store, clock, runner, deps, outcome, dones };
}

type Rig = ReturnType<typeof rig>;

/** Sends an outcome while `resume` is inside the restart, then lets the restart end. */
async function race(r: Rig, resume: () => Promise<unknown>) {
  const resuming = resume();
  await r.runner.entered;
  const started = r.clock.now();
  const during = await r.outcome("during");
  const waited = r.clock.now() - started;
  const donesDuring = r.dones();
  r.runner.go();
  await resuming;
  return { during, waited, donesDuring };
}

async function expectSerial(r: Rig, resume: () => Promise<unknown>) {
  const { during, waited, donesDuring } = await race(r, resume);
  expect(during.out).toContain('"ok":false');
  expect(during.out).toContain(`gave up after ${OUTCOME_LOCK_WAIT_MS} ms`);
  expect(waited).toBe(OUTCOME_LOCK_WAIT_MS);
  expect(donesDuring).toBe(0);
  expect(r.store.getSession(ID)?.status).toBe("running");
  expect(r.store.eventsOfKind("session.resume").length).toBe(1);
  // Control: the same outcome after the restart is accepted, so only the lock refused it.
  const after = await r.outcome("after");
  expect(after.out).toStartWith('{"ok":true');
  expect(r.dones()).toBe(1);
}

describe("an outcome of the card waits for a restart of its Engineer", () => {
  test("a manual resume holds the card lock through the restart", async () => {
    const r = rig();
    await expectSerial(r, () =>
      resumeSessionLocked({ session: ID, message: undefined, env: {}, exact: true }, r.deps),
    );
  });

  test("an automatic resume from recovery holds the card lock through the restart", async () => {
    const r = rig();
    r.store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: `eng:${CARD}`,
      text: "go on",
    });
    await expectSerial(r, () => recoverFor(ID, r.deps, {}));
  });

  test("a resume that cannot get the card lock is refused and changes nothing", async () => {
    const r = rig();
    const held = await cardLock(r.deps, CARD, 0);
    if (!held.ok) throw new Error(held.error);
    try {
      const res = await resumeSessionLocked(
        { session: ID, message: undefined, env: {}, exact: true },
        r.deps,
      );
      expect(res.ok).toBe(false);
      expect(!res.ok && res.error.kind).toBe("lock");
      expect(r.store.getSession(ID)?.status).toBe("gone");
      expect(r.runner.resumes.length).toBe(0);
    } finally {
      held.value.release();
    }
  });
});
