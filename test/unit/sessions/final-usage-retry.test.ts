import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Result } from "../../../src/core/result.ts";
import { err } from "../../../src/core/result.ts";
import type { SessionUsage } from "../../../src/core/store.ts";
import { Store } from "../../../src/core/store.ts";
import {
  GONE_WINDOW_MS,
  type LifecycleDeps,
  refreshSessions,
} from "../../../src/sessions/lifecycle.ts";
import type { SessionError, SessionRef } from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 60 * 60 * 1000;
const NOW = 10 * GONE_WINDOW_MS;

/** A runner whose machine answers each usage read with an error: no usage comes. */
class Empty extends StubRunner {
  reads: string[] = [];
  override async usage(s?: SessionRef): Promise<Result<SessionUsage | null, SessionError>> {
    this.reads.push(s?.sessionId ?? "?");
    return err<SessionError>({ kind: "usage-failed", detail: "no transcript", answered: true });
  }
}

function world() {
  const clock = new FakeClock(NOW);
  const path = join(tempDir(), "devd.db");
  const open = () => {
    const opened = Store.open(path, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    return opened.value;
  };
  const store = open();
  const runner = new Empty();
  let deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    recoverSessions: false,
  };
  const gone = (id: string, start: number) => {
    store.insertSession({
      session_id: id,
      name: `eng:${id}`,
      role: "engineer",
      card_id: id,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: start,
    });
    store.recordSessionExit(id, "blocked");
  };
  // Each poll is its own process: it opens the store again.
  const reopen = () => {
    deps.store.close();
    deps = { ...deps, store: open() };
  };
  return { clock, runner, gone, reopen, pass: () => refreshSessions(deps) };
}

describe("the final usage read of a gone session", () => {
  test("an old row with no done or blocked event is not read", async () => {
    const w = world();
    w.gone("old", 1000);
    expect((await w.pass()).ok).toBe(true);
    expect(w.runner.reads).toEqual([]);
  });

  test("an answer with no usage is not asked again for one hour, then once more", async () => {
    const w = world();
    w.gone("recent", NOW - 1000);
    expect((await w.pass()).ok).toBe(true);
    expect(w.runner.reads).toEqual(["recent"]);
    w.clock.advance(60_000);
    w.reopen();
    expect((await w.pass()).ok).toBe(true);
    expect(w.runner.reads).toEqual(["recent"]);
    w.clock.advance(HOUR - 60_000);
    w.reopen();
    expect((await w.pass()).ok).toBe(true);
    expect(w.runner.reads).toEqual(["recent", "recent"]);
  });

  test("a read made in the same millisecond as the start still starts the wait", async () => {
    const w = world();
    w.gone("same", NOW);
    expect((await w.pass()).ok).toBe(true);
    w.reopen();
    w.clock.advance(60_000);
    expect((await w.pass()).ok).toBe(true);
    expect(w.runner.reads).toEqual(["same"]);
  });
});
