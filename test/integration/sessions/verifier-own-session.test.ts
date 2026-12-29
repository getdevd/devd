/** A verifier has its own name, its own detached checkout, and no Engineer slot on HQ. */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { type SessionRow, Store } from "../../../src/core/store.ts";
import { findSession, type LifecycleDeps, resumeSession } from "../../../src/sessions/lifecycle.ts";
import { isHqVerifier, placeEngineer } from "../../../src/sessions/place.ts";
import type { SessionRef } from "../../../src/sessions/runner.ts";
import { type SessionSpec, sessionName } from "../../../src/sessions/runner.ts";
import { type SpawnDeps, spawnSession } from "../../../src/sessions/spawn.ts";
import { FakeTransport } from "../../helpers/fake-transport.ts";
import { gitIn } from "../../helpers/git-in.ts";
import { tagInstalledRelease } from "../../helpers/installed-release.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = LinearId.parse("C-1");

/** A repo with two commits; the second is the landed one. */
async function repo(): Promise<{ dir: string; landed: string }> {
  const dir = tempDir();
  await gitIn(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a"), "1");
  await gitIn(dir, "add", ".");
  await gitIn(dir, "commit", "-q", "-m", "one");
  writeFileSync(join(dir, "a"), "2");
  await gitIn(dir, "commit", "-q", "-am", "two");
  const landed = await gitIn(dir, "rev-parse", "HEAD");
  await tagInstalledRelease(dir, landed);
  return { dir, landed };
}

function openStore(): Store {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

async function world(machines?: SpawnDeps["machines"]) {
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const { dir, landed } = await repo();
  store.recordMerge({ card_id: CardId.parse("C-1"), repo: dir, merge_time: 1, card_class: "1-3" });
  store.recordLandingEvent(CardId.parse("C-1"), "c", landed, null);
  store.saveCardText({
    card_id: CARD,
    connection: "c",
    title: "T",
    description:
      "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Check.\n   host: hq\n   run: true\n   pass: ok\n",
    saved_at: 1,
  });
  const runner = new StubRunner();
  const specs: SessionSpec[] = [];
  runner.start = async (spec) => {
    if (spec === undefined) throw new Error("no spec");
    specs.push(spec);
    const sessionId = spec.sessionId ?? crypto.randomUUID();
    return ok({ sessionId, name: sessionName(spec.target), runtime: "claude", handle: sessionId });
  };
  const deps: SpawnDeps = {
    store,
    runner,
    clock,
    logger: new MemoryLogger(clock),
    lockDir: tempDir(),
    rolesDir: tempDir(),
    ...(machines === undefined ? {} : { machines, transport: new FakeTransport([]) }),
  };
  const spawn = () =>
    spawnSession(
      {
        target: { role: "engineer", card: CARD, verifier: true },
        prompt: "go",
        cwd: dir,
        env: {},
        repo: dir,
        project: "p1",
        machine: "hq",
      },
      deps,
    );
  return { store, dir, landed, specs, spawn, runner, deps, clock };
}

describe("the verifier name", () => {
  test("a verifier target is named ver:<card> and an Engineer eng:<card>", () => {
    expect(sessionName({ role: "engineer", card: CARD, verifier: true })).toBe("ver:C-1");
    expect(sessionName({ role: "engineer", card: CARD })).toBe("eng:C-1");
  });

  test("findSession tells the two apart", async () => {
    const { store } = await world();
    const rows: [string, string, boolean][] = [
      ["00000000-0000-4000-8000-000000000001", "eng:C-1", false],
      ["00000000-0000-4000-8000-000000000002", "ver:C-1", true],
    ];
    for (const [id, name, verifier] of rows)
      store.insertSession({
        session_id: id,
        name,
        role: "engineer",
        card_id: "C-1",
        project: "p1",
        machine: "hq",
        runtime: "claude",
        handle: id,
        cwd: "/x",
        status: "running",
        started_at: 1,
        ...(verifier ? { verifier: true } : {}),
      });
    expect(findSession(store, "ver:C-1")?.verifier).toBe(true);
    expect(findSession(store, "eng:C-1")?.verifier).toBeUndefined();
  });
});

describe("the verifier checkout", () => {
  test("a verifier starts on HQ in a detached checkout while the card worktree is on a worker", async () => {
    const w = await world({ w1: { slots: 1 }, hq: { slots: 1 } });
    w.store.recordWorktree({
      card_id: "C-1",
      machine: "w1",
      path: "/w1/.devd/worktrees/C-1",
      branch: "devd/C-1",
      retained: true,
      created_at: 1,
    });
    const res = await w.spawn();
    expect(res).toMatchObject({ ok: true });
    const cwd = w.specs[0]?.cwd ?? "";
    expect(cwd).toBe(join(w.dir, ".devd", "verifier", "C-1-1"));
    expect(await gitIn(cwd, "rev-parse", "HEAD")).toBe(w.landed);
    expect(await gitIn(cwd, "branch", "--show-current")).toBe("");
    expect(w.store.getWorktree("C-1", "w1")?.path).toBe("/w1/.devd/worktrees/C-1");
  });

  test("a branch held by another worktree and a diverged card worktree do not block it", async () => {
    const w = await world();
    const other = join(tempDir(), "elsewhere");
    await gitIn(w.dir, "worktree", "add", "-b", "devd/C-1", other, "HEAD~1");
    const own = join(w.dir, ".devd", "worktrees", "C-1");
    mkdirSync(join(w.dir, ".devd", "worktrees"), { recursive: true });
    await gitIn(w.dir, "worktree", "add", "--detach", own, "HEAD~1");
    const before = [await gitIn(other, "rev-parse", "HEAD"), await gitIn(own, "rev-parse", "HEAD")];
    const res = await w.spawn();
    expect(res).toMatchObject({ ok: true });
    expect(await gitIn(w.specs[0]?.cwd ?? "", "rev-parse", "HEAD")).toBe(w.landed);
    expect([
      await gitIn(other, "rev-parse", "HEAD"),
      await gitIn(own, "rev-parse", "HEAD"),
    ]).toEqual(before);
    expect(existsSync(own)).toBe(true);
  });

  test("a stopped verifier resumes in the same checkout, which is still there", async () => {
    const w = await world();
    expect(await w.spawn()).toMatchObject({ ok: true });
    const cwd = w.specs[0]?.cwd ?? "";
    const row = w.store.sessionsNamed("ver:C-1").at(-1);
    if (row === undefined) throw new Error("no verifier row");
    w.store.recordSessionExit(row.session_id, "stop");
    const resumedIn: string[] = [];
    const resume = w.runner.resume.bind(w.runner);
    w.runner.resume = async (ref: SessionRef, spec?: SessionSpec) => {
      resumedIn.push(spec?.cwd ?? "");
      return resume(ref);
    };
    const life: LifecycleDeps = {
      store: w.store,
      runner: w.runner,
      runnerFor: () => w.runner,
      clock: w.clock,
      ensure: async () => ok(undefined),
      lockDir: tempDir(),
      rolesDir: tempDir(),
    };
    const res = await resumeSession(
      {
        session: "ver:C-1",
        message: "wait ended",
        env: {},
        override: { actor: "manager", reason: "r" },
      },
      life,
    );
    expect(res.ok).toBe(true);
    expect(resumedIn).toEqual([cwd]);
    expect(existsSync(cwd)).toBe(true);
  });

  test("the session environment marks a verifier", async () => {
    const w = await world();
    await w.spawn();
    const spec = w.specs[0];
    if (spec === undefined) throw new Error("no spec");
    const { sessionEnv } = await import("../../../src/sessions/runner.ts");
    expect(sessionEnv(spec, "id").DEVD_VERIFIER).toBe("1");
  });
});

describe("HQ slots", () => {
  const rows = openStore();
  const row = (over: Partial<Parameters<Store["insertSession"]>[0]>): SessionRow => {
    const session_id = crypto.randomUUID();
    rows.insertSession({
      session_id,
      name: `x:${session_id}`,
      role: "engineer",
      card_id: "D-1",
      project: "p1",
      machine: "hq",
      runtime: "claude",
      handle: session_id,
      cwd: "/w/x",
      status: "running",
      started_at: 1,
      ...over,
    });
    const found = rows.getSession(session_id);
    if (found === null) throw new Error("no row");
    return found;
  };

  test("an HQ verifier needs no Engineer slot and holds none", () => {
    const engineer = row({ card_id: "D-1" });
    const verifier = row({ card_id: "C-1", verifier: true });
    const placed = placeEngineer({
      machines: { hq: { slots: 1 }, w1: { slots: 1, repos: { p1: ["/w1/r"] } } },
      project: "p1",
      running: [engineer, row({ machine: "w1", card_id: "D-2" })],
      reachable: new Set(["hq", "w1"]),
      verifierOnHq: true,
    });
    expect(placed.ok && placed.value.machine).toBe("hq");
    // An HQ verifier does not fill HQ: an Engineer still fits there.
    const next = placeEngineer({
      machines: { hq: { slots: 1 } },
      project: "p1",
      running: [verifier],
      reachable: new Set(["hq"]),
    });
    expect(next.ok).toBe(true);
    expect(isHqVerifier(verifier)).toBe(true);
    expect(isHqVerifier(engineer)).toBe(false);
  });

  test("an HQ verifier does not count against the Engineer cap", () => {
    const placed = placeEngineer({
      machines: { hq: { slots: 1 }, w1: { slots: 2, repos: { p1: ["/w1/r"] } } },
      project: "p1",
      running: [row({ machine: "w1" }), row({ verifier: true, card_id: "C-1" })],
      reachable: new Set(["hq", "w1"]),
      maxEngineers: 2,
    });
    expect(placed.ok).toBe(true);
  });
});
