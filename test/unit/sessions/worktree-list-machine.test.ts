import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { listWorktrees } from "../../../src/sessions/worktrees.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SID = "11111111-1111-4111-8111-111111111111";

test("worktree list: a row takes the state of the card's session only on that session's machine", async () => {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const gone = join(tempDir(), "not-here");
  store.insertSession({
    session_id: SID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "w1",
    runtime: "remote",
    handle: "h",
    cwd: `${gone}/w1`,
    status: "running",
    started_at: 1,
  });
  const row = (machine: string, path: string) =>
    store.recordWorktree({ card_id: "A-1", machine, path, branch: "devd/A-1", created_at: 1 });
  row("w1", `${gone}/w1`);
  row("w2", `${gone}/w2`);
  row("hq", `${gone}/hq`);
  // HQ's runner does not know the worker's session; only w1's runner reports it running.
  const local = new StubRunner();
  const w1 = new StubRunner();
  w1.status_.set(SID, "running");
  const runnerFor = (m: string) => (m === "w1" ? w1 : new StubRunner());
  const deps = { store, runner: local, runnerFor, clock, git: NO_GIT, lockDir: tempDir() };
  const states = async () =>
    Object.fromEntries((await listWorktrees(deps)).rows.map((r) => [r.machine, r.state]));
  expect(await states()).toEqual({ w1: "live", w2: "ended", hq: "missing" });
  w1.status_.set(SID, "stopped");
  expect(await states()).toEqual({ w1: "ended", w2: "ended", hq: "missing" });

  // Without a worker runner, a running session's row is live with a warning.
  const { runnerFor: _omit, ...noRunner } = deps;
  const listed = await listWorktrees(noRunner);
  expect(listed.rows.find((r) => r.machine === "w1")?.state).toBe("live");
  expect(listed.warnings.join("\n")).toContain("no runner for machine w1");

  // A gone session or a card with no session needs no runner: the row is ended.
  store.recordSessionExit(SID, null);
  const gone_ = await listWorktrees(noRunner);
  expect(gone_.rows.find((r) => r.machine === "w1")?.state).toBe("ended");
  expect(gone_.warnings.filter((w) => w.includes("no runner"))).toEqual([]);
  store.recordWorktree({
    card_id: "B-1",
    machine: "w1",
    path: `${gone}/b`,
    branch: "devd/B-1",
    created_at: 1,
  });
  const none = await listWorktrees(noRunner);
  expect(none.rows.find((r) => r.card === "B-1")?.state).toBe("ended");
  expect(none.warnings.filter((w) => w.includes("no runner"))).toEqual([]);
});
