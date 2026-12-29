import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverFor } from "../../../src/sessions/lifecycle.ts";
import type { Placement } from "../../../src/sessions/place.ts";
import type { Relocator } from "../../../src/sessions/relocate.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };

function machines(aliases = ["f4", "f3"]): NonNullable<Config["machines"]> {
  const out: NonNullable<Config["machines"]> = {};
  for (const a of aliases) out[a] = { slots: 1, ssh, repos: { p1: [`/r/${a}`] } };
  return out;
}

function rig(max?: number, aliases?: string[]) {
  const clock = new FakeClock(10 * 3_600_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = new StubRunner();
  const starts: Placement[] = [];
  const relocate: Relocator = {
    reachable: async () => new Set(Object.keys(machines(aliases))),
    oldWork: async () => [],
    start: async (_row, to) => {
      starts.push(to);
      return ok({
        handle: "h2",
        cwd: `${to.repoPath}/wt`,
        branch: "devd/A-1",
        secretHash: "a".repeat(64),
        notes: [],
      });
    },
  };
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: machines(aliases),
    maxEngineers: max,
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    relocate,
  };
  const add = (id: string, card: string, machine: string, gone: boolean) => {
    const row: NewSession = {
      session_id: id,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p1",
      machine,
      runtime: "claude",
      handle: "h",
      cwd: `/r/${machine}/.devd/worktrees/${card}`,
      status: "running",
      started_at: clock.now() - 60_000,
    };
    insertOpen(store, row);
    if (gone) store.recordSessionExit(id, null);
  };
  const recover = async () => {
    store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "eng:A-1",
      text: "go",
    });
    clock.advance(10 * 60_000);
    return recoverFor("eng:A-1", deps, {});
  };
  return { store, add, recover, starts, runner, deps };
}

describe("an automatic resume when the home machine is full", () => {
  test("starts on a machine with a free slot", async () => {
    const r = rig();
    r.add("a", "A-1", "f4", true);
    r.add("b", "B-1", "f4", false);
    await r.recover();
    expect(r.starts.map((s) => s.machine)).toEqual(["f3"]);
    expect(r.store.getSession("a")?.machine).toBe("f3");
    expect(r.runner.resumes).toHaveLength(0);
  });

  test("with no free slot anywhere it is refused with the existing message and starts nothing", async () => {
    const r = rig();
    r.add("a", "A-1", "f4", true);
    r.add("b", "B-1", "f4", false);
    r.add("c", "C-1", "f3", false);
    const warnings = await r.recover();
    expect(warnings.join("\n")).toContain("no machine has a free slot for p1");
    expect(r.starts).toHaveLength(0);
    expect(r.runner.resumes).toHaveLength(0);
    expect(r.store.getSession("a")?.status).toBe("gone");
  });

  test.each([2, 4])("a free machine is not used while the cap of %i is reached", async (cap) => {
    const r = rig(cap, ["f4", "f3", "f1", "f2", "f5", "f6"]);
    r.add("a", "A-1", "f4", true);
    // One Engineer on each of `cap` machines; f4, its own, and f3 stay free.
    for (const [i, m] of ["f1", "f2", "f5", "f6"].slice(0, cap).entries())
      r.add(`live${i}`, `L-${i}`, m, false);
    const warnings = await r.recover();
    expect(warnings.join("\n")).toContain(`engineer cap ${cap}`);
    expect(r.starts).toHaveLength(0);
    expect(r.runner.resumes).toHaveLength(0);
    expect(r.store.runningSessions().filter((x) => x.role === "engineer")).toHaveLength(cap);
  });
});
