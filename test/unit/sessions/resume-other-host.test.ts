import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, resumeSession } from "../../../src/sessions/lifecycle.ts";
import type { Placement } from "../../../src/sessions/place.ts";
import type { Moved, Relocator } from "../../../src/sessions/relocate.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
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
  const relocate: Relocator = {
    reachable: async () => new Set(Object.keys(opts.machines ?? machines())),
    oldWork: async () => ["uncommitted work stays in the old worktree f4:/r/f4/wt"],
    start: async (_row, to) => {
      starts.push(to);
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

/** The reason of a refusal; "" for a success or any other kind of error, which fails the test. */
function refusalOf(res: Awaited<ReturnType<typeof resumeSession>>): string {
  return !res.ok && res.error.kind === "refused" ? res.error.reason : "";
}

describe("resume when the home host is full", () => {
  test("starts on another host and stores it on the row", async () => {
    const r = rig();
    r.add(GONE, "eng:A-1", "A-1", "f4", true);
    r.add("b", "eng:B-1", "B-1", "f4", false);
    const res = await r.resume();
    expect(res.ok).toBe(true);
    expect(r.starts.map((s) => s.machine)).toEqual(["f3"]);
    const row = r.store.getSession(GONE);
    expect(row?.machine).toBe("f3");
    expect(row?.status).toBe("running");
    expect(row?.cwd).toBe("/r/f3/.devd/worktrees/A-1");
    if (res.ok) {
      expect(res.value.address).toBe("f3/eng:A-1");
      expect(res.value.warnings.join("\n")).toContain("uncommitted work stays in the old worktree");
    }
    expect(r.runner.resumes).toHaveLength(0);
  });

  test("a card of several repositories is not moved: refused, nothing starts, the row stays", async () => {
    const r = rig();
    r.add(GONE, "eng:A-1", "A-1", "f4", true);
    r.add("b", "eng:B-1", "B-1", "f4", false);
    r.store.setCardRepos("A-1", [
      { repo_key: "a", clone_root: "/r/f4" },
      { repo_key: "b", clone_root: "/r/f4b" },
    ]);
    const before = r.store.getSession(GONE);
    const res = await r.resume();
    expect(refusalOf(res)).toContain("a card of several repositories must stay on f4");
    expect(r.starts).toEqual([]);
    expect(r.store.getSession(GONE)).toEqual(before);
  });

  test("a card whose proof must come from its full home host is not moved: refused, nothing starts", async () => {
    const r = rig();
    r.add(GONE, "eng:A-1", "A-1", "f4", true);
    r.add("b", "eng:B-1", "B-1", "f4", false);
    r.store.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "c",
      title: "T",
      description:
        "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: f4 | output: ~/p.txt | assert: Live. host: f4; output: ~/p.txt\n",
      saved_at: 1,
    });
    seedSpecState(r.store, "A-1", "PASS");
    const before = r.store.getSession(GONE);
    const res = await r.resume();
    expect(refusalOf(res)).toContain("the card's post-deploy proof must come from f4");
    expect(r.starts).toEqual([]);
    expect(r.store.getSession(GONE)).toEqual(before);
  });

  test("a card whose proof host is another worker moves only there", async () => {
    const r = rig({ machines: machines({ f5: { slots: 1 } }) });
    r.add(GONE, "eng:A-1", "A-1", "f4", true);
    r.add("b", "eng:B-1", "B-1", "f4", false);
    r.store.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "c",
      title: "T",
      description:
        "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: f5 | output: ~/p.txt | assert: Live. host: f5; output: ~/p.txt\n",
      saved_at: 1,
    });
    seedSpecState(r.store, "A-1", "PASS");
    expect((await r.resume()).ok).toBe(true);
    expect(r.starts.map((s) => s.machine)).toEqual(["f5"]);
  });

  test("a free home host keeps the session", async () => {
    const r = rig();
    r.add(GONE, "eng:A-1", "A-1", "f4", true);
    const res = await r.resume();
    expect(res.ok).toBe(true);
    expect(r.starts).toHaveLength(0);
    expect(r.store.getSession(GONE)?.machine).toBe("f4");
    expect(r.runner.resumes).toHaveLength(1);
  });

  test("every host full: refuses and lists who holds each slot", async () => {
    const r = rig();
    r.add(GONE, "eng:A-1", "A-1", "f4", true);
    r.add("b", "eng:B-1", "B-1", "f4", false);
    r.add("c", "eng:C-1", "C-1", "f3", false);
    const res = await r.resume();
    expect(refusalOf(res)).toContain("f4: full (eng:B-1)");
    expect(refusalOf(res)).toContain("f3: full (eng:C-1)");
    expect(r.starts).toHaveLength(0);
    expect(r.store.getSession(GONE)?.machine).toBe("f4");
  });

  test("a reached cap refuses and names the cap", async () => {
    const r = rig({ max: 2 });
    r.add(GONE, "eng:A-1", "A-1", "f4", true);
    r.add("b", "eng:B-1", "B-1", "f4", false);
    r.add("c", "eng:C-1", "C-1", "f4", false);
    const res = await r.resume();
    expect(refusalOf(res)).toContain("engineer cap 2");
    expect(r.starts).toHaveLength(0);
  });

  test("a host that takes no Engineers is never chosen", async () => {
    const r = rig({ machines: machines({ f3: { slots: 1, engineers: false } }) });
    r.add(GONE, "eng:A-1", "A-1", "f4", true);
    r.add("b", "eng:B-1", "B-1", "f4", false);
    const res = await r.resume();
    expect(res.ok).toBe(false);
    expect(r.starts).toHaveLength(0);
  });

  test("a host with 2 slots takes the resume as its last slot, and not when full", async () => {
    const two = machines({ f3: { slots: 2 } });
    const a = rig({ machines: two });
    a.add(GONE, "eng:A-1", "A-1", "f4", true);
    a.add("b", "eng:B-1", "B-1", "f4", false);
    a.add("c", "eng:C-1", "C-1", "f3", false);
    const first = await a.resume();
    expect(first.ok).toBe(true);
    expect(a.starts.map((s) => s.machine)).toEqual(["f3"]);

    const b = rig({ machines: two });
    b.add(GONE, "eng:A-1", "A-1", "f4", true);
    b.add("b", "eng:B-1", "B-1", "f4", false);
    b.add("c", "eng:C-1", "C-1", "f3", false);
    b.add("d", "eng:D-1", "D-1", "f3", false);
    expect((await b.resume()).ok).toBe(false);
    expect(b.starts).toHaveLength(0);
  });

  test("a failed start exits with an error and leaves the row on the old host", async () => {
    const r = rig({ start: err("could not start on f3: no space") });
    r.add(GONE, "eng:A-1", "A-1", "f4", true);
    r.add("b", "eng:B-1", "B-1", "f4", false);
    const res = await r.resume();
    expect(res.ok).toBe(false);
    const row = r.store.getSession(GONE);
    expect(row?.machine).toBe("f4");
    expect(row?.status).toBe("gone");
  });
});
