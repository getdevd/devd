/** The spawn lock covers admission only: it is released before the session start begins. */
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionTarget } from "../../../src/sessions/runner.ts";
import { sessionsLock, spawnSession } from "../../../src/sessions/spawn.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const engineer = (card: string): SessionTarget => ({
  role: "engineer",
  card: LinearId.parse(card),
});

test("a second call gets the lock while the first session start is paused", async () => {
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const lockDir = tempDir();
  const deps = {
    store: opened.value,
    runner: new StubRunner(),
    clock,
    logger: new MemoryLogger(clock),
    lockDir,
    rolesDir: tempDir(),
  };
  let reached!: () => void;
  const atStart = new Promise<void>((r) => {
    reached = r;
  });
  let finish!: () => void;
  const paused = new Promise<void>((r) => {
    finish = r;
  });
  const request = (card: string, makeBrief: () => Promise<string>) => ({
    target: engineer(card),
    prompt: undefined,
    cwd: tempDir(),
    env: {},
    repo: "/hq/repo",
    project: "p1",
    makeBrief,
  });
  const first = spawnSession(
    // The start asks for the brief first: it stays here until the test lets it go.
    request("X-2", async () => {
      reached();
      await paused;
      return "brief";
    }),
    deps,
  );
  try {
    // The handshake ends early if the first spawn ends before its start is reached; the test timeout bounds the rest.
    const reachedStart = await Promise.race([atStart.then(() => true), first.then(() => false)]);
    expect(reachedStart).toBe(true);
    // The session start is running; a second call takes the lock at once and admits its card.
    const second = await sessionsLock(deps, 0);
    expect(second.ok).toBe(true);
    if (second.ok) second.value.release();
    const other = await spawnSession(
      request("X-3", async () => "brief"),
      deps,
    );
    expect(!other.ok && other.error.kind === "lock").toBe(false);
  } finally {
    finish();
    await first;
  }
  const trace = join(lockDir, "spawn.lock.trace");
  const steps = (existsSync(trace) ? readFileSync(trace, "utf8") : "")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => l.split(" ")[1]);
  expect(steps.slice(0, 3)).toEqual(["admission-complete", "lock-release", "session-start-begin"]);
});
