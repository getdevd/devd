/** Engineers may share a clone, but never an active worktree. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, resumeSession } from "../../../src/sessions/lifecycle.ts";
import type { Relocator } from "../../../src/sessions/relocate.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

function rig(goneClone: string, sameWorktree = false) {
  const clock = new FakeClock(10_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4, repos: { acmeco: ["/r/one", "/r/two"] } },
    w2: { slots: 4, ssh: { host: "h", user: "u", key: "/k" }, repos: { acmeco: ["/r/three"] } },
  };
  const sharedWorktree = tempDir();
  const add = (id: string, card: string, clone: string, gone: boolean) => {
    store.insertSession({
      session_id: id,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "images",
      repo_key: "acmeco",
      clone_root: clone,
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: sameWorktree ? sharedWorktree : tempDir(),
      status: "running",
      started_at: clock.now(),
    });
    if (gone) store.recordSessionExit(id, null);
  };
  add("gone-1", "A-1", goneClone, true);
  add("live-1", "A-2", "/r/one", false);
  const tried: string[] = [];
  const relocate: Relocator = {
    reachable: async () => new Set(Object.keys(machines)),
    oldWork: async () => [],
    start: async (_row, to) => {
      tried.push(to.machine);
      return err<string>("not expected");
    },
  };
  const runner = new StubRunner();
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines,
    relocate,
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  return {
    store,
    runner,
    tried,
    resume: () => resumeSession({ session: "gone-1", message: undefined, env: {} }, deps),
  };
}

test("a gone Engineer resumes in its own clone while another runs in a different clone", async () => {
  const r = rig("/r/two");
  const res = await r.resume();
  expect(res.ok).toBe(true);
  expect(r.runner.resumes).toHaveLength(1);
  const row = r.store.listSessions().find((s) => s.session_id === "gone-1");
  expect(row?.clone_root).toBe("/r/two");
  expect(row?.clone_root).not.toBe(
    r.store.listSessions().find((s) => s.session_id === "live-1")?.clone_root,
  );
});

test("different worktrees in one clone can resume concurrently", async () => {
  const r = rig("/r/one");
  const res = await r.resume();
  expect(res.ok).toBe(true);
  expect(r.runner.resumes).toHaveLength(1);
  expect(r.tried).toEqual([]);
});

test("the same worktree cannot have a second writer", async () => {
  const r = rig("/r/one", true);
  const res = await r.resume();
  expect(res.ok).toBe(false);
  if (!res.ok)
    expect(res.error).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("worktree"),
    });
  expect(r.runner.resumes).toHaveLength(0);
  expect(r.tried).toEqual([]);
});
