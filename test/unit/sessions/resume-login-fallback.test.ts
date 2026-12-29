import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, resumeSession } from "../../../src/sessions/lifecycle.ts";
import type { Moved, Relocator } from "../../../src/sessions/relocate.ts";
import type { SessionError, SessionRef } from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };
const GONE = "00000000-0000-4000-8000-0000000000a1";
const NO_LOGIN = "could not start on x: devd spawn: refused:\n  claude-login: no claude.ai login";

/** `home` is full, so a resume moves to the first of `hosts` that starts it. */
/** The Engineer's own host resumes in place, and the resume finds no login there. */
class NoLoginRunner extends StubRunner {
  override async resume(s: SessionRef): Promise<Result<void, SessionError>> {
    this.resumes.push(s.sessionId);
    return err({ kind: "start-failed", detail: NO_LOGIN });
  }
}

function rig(
  hosts: Record<string, { slots: number; fails?: string }>,
  home: "full" | "free-no-login" = "full",
) {
  const clock = new FakeClock(10_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const machines: NonNullable<Config["machines"]> = {
    home: { slots: 1, ssh, repos: { p1: ["/r/home"] } },
  };
  for (const [a, h] of Object.entries(hosts))
    machines[a] = { slots: h.slots, ssh, repos: { p1: [`/r/${a}`] } };
  const tried: string[] = [];
  const relocate: Relocator = {
    reachable: async () => new Set(Object.keys(machines)),
    oldWork: async () => [],
    start: async (_row, to) => {
      tried.push(to.machine);
      const fails = hosts[to.machine]?.fails;
      if (fails !== undefined) return err<string>(fails);
      return ok<Moved>({
        handle: "h2",
        cwd: `${to.repoPath}/wt`,
        branch: "devd/A-1",
        secretHash: "a".repeat(64),
        notes: [],
      });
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
  const runner = home === "free-no-login" ? new NoLoginRunner() : new StubRunner();
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines,
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    relocate,
  };
  add(GONE, "eng:A-1", "A-1", "home", true);
  if (home === "full") add("b", "eng:B-1", "B-1", "home", false);
  for (const [a, h] of Object.entries(hosts))
    if (h.slots === 0) add(`full-${a}`, `eng:F-${a}`, `F-${a}`, a, false);
  const baseline = Math.max(0, ...store.pendingMessages(["tl:p1"]).map((m) => m.id));
  return {
    store,
    tried,
    resume: () => resumeSession({ session: GONE, message: undefined, env: {} }, deps),
    blocked: () => store.eventsOfKind("card.blocked"),
    tells: () => store.pendingMessages(["tl:p1"]).filter((m) => m.id > baseline),
  };
}

describe("resume skips a host with no claude.ai login", () => {
  test("the next host with a login takes the session", async () => {
    const r = rig({ a: { slots: 1, fails: NO_LOGIN }, b: { slots: 1 } });
    const res = await r.resume();
    expect(res.ok).toBe(true);
    expect(r.tried).toEqual(["a", "b"]);
    expect(r.store.getSession(GONE)?.machine).toBe("b");
    expect(r.blocked()).toHaveLength(0);
    expect(r.tells()).toHaveLength(0);
  });

  test("two hosts without a login, then a third", async () => {
    const r = rig({
      a: { slots: 1, fails: NO_LOGIN },
      b: { slots: 1, fails: NO_LOGIN },
      c: { slots: 1 },
    });
    expect((await r.resume()).ok).toBe(true);
    expect(r.tried).toEqual(["a", "b", "c"]);
    expect(r.store.getSession(GONE)?.machine).toBe("c");
  });

  test("no host left: one blocked event naming each host, one tell, still resumable", async () => {
    const r = rig({ a: { slots: 1, fails: NO_LOGIN }, b: { slots: 0 } });
    const res = await r.resume();
    expect(res.ok).toBe(false);
    const events = r.blocked();
    expect(events).toHaveLength(1);
    const reason = String(events[0]?.data.reason);
    expect(reason).toContain("a: no claude.ai login");
    expect(reason).toContain("b: full");
    expect(r.tells()).toHaveLength(1);
    expect(r.store.getSession(GONE)?.status).toBe("gone");
    expect(r.store.getSession(GONE)?.machine).toBe("home");
  });

  test("a transport error stops the resume at that host", async () => {
    const r = rig({
      a: { slots: 1, fails: "could not start on a: ssh: connection refused" },
      b: { slots: 1 },
    });
    const res = await r.resume();
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).toContain("ssh: connection refused");
    expect(r.tried).toEqual(["a"]);
    expect(r.blocked()).toHaveLength(0);
  });

  test("a missing login on the Engineer's own host sends it to the next host", async () => {
    const r = rig({ a: { slots: 1 } }, "free-no-login");
    expect((await r.resume()).ok).toBe(true);
    expect(r.tried).toEqual(["a"]);
    expect(r.store.getSession(GONE)?.machine).toBe("a");
    expect(r.blocked()).toHaveLength(0);
    expect(r.tells()).toHaveLength(0);
  });

  test("a login failure beside another preflight failure stops the resume", async () => {
    const mixed = `${NO_LOGIN}\n    fix: claude auth login\n  linger: linger is off\n    fix: loginctl enable-linger u`;
    const r = rig({ a: { slots: 1, fails: mixed }, b: { slots: 1 } });
    const res = await r.resume();
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).toContain("linger is off");
    expect(r.tried).toEqual(["a"]);
    expect(r.blocked()).toHaveLength(0);
    expect(r.tells()).toHaveLength(0);
  });

  test("one host with a login takes the session without a blocked event", async () => {
    const r = rig({ a: { slots: 1 } });
    expect((await r.resume()).ok).toBe(true);
    expect(r.store.getSession(GONE)?.machine).toBe("a");
    expect(r.blocked()).toHaveLength(0);
    expect(r.tells()).toHaveLength(0);
  });
});
