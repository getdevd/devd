import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, resumeSession } from "../../../src/sessions/lifecycle.ts";
import type { Placement } from "../../../src/sessions/place.ts";
import type { Moved, Relocator } from "../../../src/sessions/relocate.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };
const GONE = "00000000-0000-4000-8000-0000000000a1";

function machines(extra: Partial<Record<string, { slots: number; engineers?: boolean }>> = {}) {
  const base: Record<string, { slots: number; engineers?: boolean }> = {
    f4: { slots: 1 },
    f3: { slots: 1 },
    ...extra,
  };
  const out: NonNullable<Config["machines"]> = {};
  for (const [a, m] of Object.entries(base))
    out[a] = { ...m, ssh, repos: { p1: [`/r/${a}`, `/r/${a}b`] } };
  return out;
}

function rig(
  opts: { machines?: Config["machines"]; max?: number; start?: Result<Moved, string> } = {},
) {
  const clock = new FakeClock(10_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = new StubRunner();
  const starts: Placement[] = [];
  let pushed = false;
  const relocate: Relocator = {
    reachable: async () => new Set(Object.keys(opts.machines ?? machines())),
    oldWork: async () =>
      pushed ? [] : ["unpushed commits stay in the old worktree f4:/r/f4/wt; they were not moved"],
    start: async (_row, to) => {
      starts.push(to);
      pushed = true;
      return (
        opts.start ??
        ok({
          handle: "h2",
          cwd: `${to.repoPath}/.devd/worktrees/A-1`,
          branch: "devd/A-1",
          secretHash: "a".repeat(64),
          notes: [],
        })
      );
    },
  };
  const add = (id: string, name: string, card: string, machine: string, gone: boolean) => {
    store.insertSession({
      session_id: id,
      name,
      role: "engineer",
      card_id: card,
      project: "p1",
      machine,
      runtime: "claude",
      handle: "h",
      cwd: `/r/${machine}/.devd/worktrees/${card}`,
      status: "running",
      started_at: clock.now(),
    });
    if (gone) store.recordSessionExit(id, null);
  };
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: opts.machines ?? machines(),
    maxEngineers: opts.max,
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    relocate,
  };
  const resume = () => resumeSession({ session: GONE, message: undefined, env: {} }, deps);
  return { store, add, resume, starts, runner };
}

describe("the old worktree warning after a push", () => {
  test("a move that pushed the branch does not warn about unpushed commits", async () => {
    const r = rig();
    r.add(GONE, "eng:A-1", "A-1", "f4", true);
    r.add("b", "eng:B-1", "B-1", "f4", false);
    const res = await r.resume();
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.warnings.join("\n")).not.toContain("unpushed commits stay");
  });
});
