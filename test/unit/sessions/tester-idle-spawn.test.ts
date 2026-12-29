/** A plain Engineer spawn replaces the idle Tester of its card; a running Tester still refuses it. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err } from "../../../src/core/result.ts";
import { type NewSession, type SessionRow, Store } from "../../../src/core/store.ts";
import type { SessionTarget } from "../../../src/sessions/runner.ts";
import { refusal, spawnSession } from "../../../src/sessions/spawn.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = LinearId.parse("X-1");
const PLAIN: SessionTarget = { role: "engineer", card: CARD };
const TESTER_ID = "00000000-0000-4000-8000-000000000001";

function row(over: Partial<NewSession>): NewSession {
  return {
    session_id: TESTER_ID,
    name: "eng:X-1",
    role: "engineer",
    card_id: "X-1",
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: "h1",
    cwd: "/w/X-1",
    status: "running",
    started_at: 1_000,
    ...over,
  };
}

function rig(tester: boolean, idle: boolean) {
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  try {
    store.insertSession({ ...row({}), ...(tester ? { tester: true } : {}) });
  } catch {
    // A store that cannot mark a Tester: the plain row stands in, and `marked` tells it.
    store.insertSession(row({}));
  }
  if (idle) store.setIdleSince(TESTER_ID, 4_000);
  return { clock, store, marked: store.getSession(TESTER_ID)?.tester === true };
}

const live = (store: Store): readonly SessionRow[] => store.liveSessions();

describe("refusal for a plain Engineer spawn", () => {
  test("an idle Tester of the card does not refuse it", () => {
    const { store, marked } = rig(true, true);
    expect(marked).toBe(true);
    expect(refusal(PLAIN, live(store))).toBeNull();
  });

  test("a Tester that runs a turn refuses with engineer-running", () => {
    const { store, marked } = rig(true, false);
    expect(marked).toBe(true);
    expect(refusal(PLAIN, live(store))?.code).toBe("engineer-running");
  });

  test("an idle Engineer that is not a Tester refuses with engineer-running", () => {
    const { store } = rig(false, true);
    expect(refusal(PLAIN, live(store))?.code).toBe("engineer-running");
  });

  test("a Tester spawn is still refused while an idle Tester runs", () => {
    const { store, marked } = rig(true, true);
    expect(marked).toBe(true);
    expect(refusal({ role: "engineer", card: CARD, tester: true }, live(store))?.code).toBe(
      "engineer-running",
    );
  });
});

describe("the Engineer spawn that replaces an idle Tester", () => {
  async function spawn(tester: boolean, idle: boolean) {
    const { clock, store, marked } = rig(tester, idle);
    expect(marked).toBe(tester);
    const runner = new StubRunner();
    runner.status_.set(TESTER_ID, "running");
    runner.start = async () => err({ kind: "start-failed", detail: "no local start expected" });
    const res = await spawnSession(
      {
        target: PLAIN,
        prompt: undefined,
        cwd: tempDir(),
        env: {},
        repo: "/hq/repo",
        project: "p1",
      },
      {
        store,
        runner,
        clock,
        logger: new MemoryLogger(clock),
        lockDir: tempDir(),
        rolesDir: tempDir(),
      },
    );
    return { res, runner, store };
  }

  test("stops the Tester with the reason text", async () => {
    const { res, runner, store } = await spawn(true, true);
    expect(runner.stops).toEqual([TESTER_ID]);
    const old = store.getSession(TESTER_ID);
    expect(old?.status).toBe("gone");
    expect(old?.stop_reason).toBe("Tester finished; the Engineer starts");
    // The only failure is the fake start, so the limit check passed.
    expect(!res.ok && res.error.kind === "limit").toBe(false);
  });

  test("a running Tester is not stopped and the spawn is refused", async () => {
    const { res, runner, store } = await spawn(true, false);
    expect(runner.stops).toEqual([]);
    expect(store.getSession(TESTER_ID)?.status).toBe("running");
    expect(!res.ok && res.error.kind === "limit" && res.error.refusal.code).toBe(
      "engineer-running",
    );
  });
});

test("the Tester mark survives a store round trip", () => {
  const { store } = rig(true, false);
  expect(store.getSession(TESTER_ID)?.tester).toBe(true);
  const plain = rig(false, false);
  expect(plain.store.getSession(TESTER_ID)?.tester).toBeUndefined();
});
