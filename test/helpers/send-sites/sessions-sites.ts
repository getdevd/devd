/** The send sites of `src/sessions`: an idle stop, a refused resume, a pointer that gave up, a stalled prompt. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { idleStopStep } from "../../../src/sessions/idle-stop.ts";
import {
  type LifecycleDeps,
  recoverFor,
  recoverSessionsLocked,
  restoreFromLiveList,
  resumeSession,
} from "../../../src/sessions/lifecycle.ts";
import type { Moved, Relocator } from "../../../src/sessions/relocate.ts";
import type {
  SessionError,
  SessionRef,
  SessionStatus,
  StopOutcome,
} from "../../../src/sessions/runner.ts";
import { nudgeStalledPrompts } from "../../../src/sessions/stalled-prompt.ts";
import { tellStalledVerifies } from "../../../src/sessions/stalled-verify.ts";
import { WAKE_AFTER_S } from "../../../src/sessions/wake.ts";
import { insertOpen } from "../open-card.ts";
import { StubRunner } from "../stub-runner.ts";
import { tempDir } from "../tmp.ts";
import { addSession, type Ran, type Row, type Site } from "./kit.ts";
import { fileStore, ranOn, storeTell } from "./tick-kit.ts";

const row = (kind: string, to: string, state: Row["state"] = "pending"): Row[] => [
  { kind, to, state },
];

const HOUR = 3_600_000;

/** A stop that always fails, as a host that does not answer. */
class FailingStop extends StubRunner {
  override async status(s: SessionRef): Promise<Result<SessionStatus, SessionError>> {
    return super.status(s);
  }
  override async stop(): Promise<Result<StopOutcome, SessionError>> {
    return err({ kind: "stop-failed", detail: "boom" });
  }
}

/** An Engineer that is idle after its nudges, whose stop fails three times. */
async function idleStopRun(): Promise<Ran> {
  const ID = "00000000-0000-4000-8000-000000000001";
  const dir = tempDir();
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new FailingStop();
  const cwd = join(dir, "wt");
  mkdirSync(cwd, { recursive: true });
  const deps = { store, runner, clock, lockDir: join(dir, "locks"), rolesDir: join(dir, "roles") };
  store.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: ID,
    cwd,
    status: "running",
    started_at: 1_000,
  });
  runner.status_.set(ID, "running");
  store.setIdleSince(ID, 5);
  store.markStopping(ID, () => true);
  const after = store.maxMessageId();
  for (let i = 0; i < 3; i++) await idleStopStep(ID, deps);
  return { store, after };
}

const NO_LOGIN = "could not start on x: devd spawn: refused:\n  claude-login: no claude.ai login";

/** A resume whose first host has no login and whose second host is full: no host is left. */
async function hostsRefusedRun(): Promise<Ran> {
  const ssh = { host: "h", user: "u", key: "/k" };
  const clock = new FakeClock(10_000);
  const store = fileStore(clock);
  const machines: NonNullable<Config["machines"]> = {
    home: { slots: 1, ssh, repos: { p1: ["/r/home"] } },
    a: { slots: 1, ssh, repos: { p1: ["/r/a"] } },
    b: { slots: 0, ssh, repos: { p1: ["/r/b"] } },
  };
  const relocate: Relocator = {
    reachable: async () => new Set(Object.keys(machines)),
    oldWork: async () => [],
    start: async (_row, to) =>
      to.machine === "a"
        ? err<string>(NO_LOGIN)
        : ok<Moved>({
            handle: "h2",
            cwd: `${to.repoPath}/wt`,
            branch: "devd/A-1",
            secretHash: "a".repeat(64),
            notes: [],
          }),
  };
  const gone = "00000000-0000-4000-8000-0000000000a1";
  const add = (id: string, name: string, card: string, gonne: boolean) => {
    store.insertSession({
      session_id: id,
      name,
      role: "engineer",
      card_id: card,
      project: "p1",
      machine: "home",
      runtime: "claude",
      handle: "h",
      cwd: `/r/home/.devd/worktrees/${card}`,
      status: "running",
      started_at: clock.now(),
    });
    if (gonne) store.recordSessionExit(id, null);
  };
  add(gone, "eng:A-1", "A-1", true);
  add("b", "eng:B-1", "B-1", false);
  const full = "full-b";
  store.insertSession({
    session_id: full,
    name: "eng:F-b",
    role: "engineer",
    card_id: "F-b",
    project: "p1",
    machine: "b",
    runtime: "claude",
    handle: "h",
    cwd: "/r/b/wt",
    status: "running",
    started_at: clock.now(),
  });
  const runner = new StubRunner();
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
  return ranOn(store, () => resumeSession({ session: gone, message: undefined, env: {} }, deps));
}

/** An idle live Engineer of project `p` with a typing fake; the owner sends it lines. */
function pointerWorld(typeInto: NonNullable<LifecycleDeps["typeInto"]>) {
  const clock = new FakeClock(100 * HOUR);
  const store = fileStore(clock);
  const runner = new StubRunner();
  runner.activity = async () => ok({ quiet_s: 1, tool_running: true });
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    waitsDir: tempDir(),
    typeInto,
  };
  store.insertSession({
    session_id: "s-1",
    name: "eng:A-1",
    role: "engineer",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: clock.now() - 10 * HOUR,
  });
  store.setIdleSince("s-1", clock.now() - 1000);
  store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "eng:A-1",
    text: "go on",
  });
  // A team lead that never acks either: its parent is the EM, or the owner when none runs.
  store.insertSession({
    session_id: "s-2",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h2",
    cwd: "/w",
    status: "running",
    started_at: clock.now() - 10 * HOUR,
  });
  store.setIdleSince("s-2", clock.now() - 1000);
  store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "tl:p",
    text: "go on",
  });
  return { store, clock, deps };
}

/** Three pointers that the Engineer never acks: the fourth pass tells the team lead. */
async function pointerExhaustedRun(): Promise<Ran> {
  const w = pointerWorld(async (_row, _text, onSubmitted) => {
    onSubmitted?.();
    return null;
  });
  const step = WAKE_AFTER_S * 1000 + 1000;
  const pass = () => recoverSessionsLocked(w.deps, {}, null, () => true, new Set(), true);
  const after = w.store.maxMessageId();
  await pass();
  for (let i = 0; i < 2; i++) {
    w.clock.advance(step);
    await pass();
  }
  w.clock.advance(step);
  await pass();
  w.clock.advance(2 * HOUR);
  await pass();
  return { store: w.store, after };
}

/** A pointer that the input box refuses because it holds a draft. */
async function draftRefusedRun(): Promise<Ran> {
  const w = pointerWorld(async () => "prompt holds a draft (pane capture: x)");
  const after = w.store.maxMessageId();
  await recoverFor("eng:A-1", w.deps, {});
  await recoverFor("tl:p", w.deps, {});
  return { store: w.store, after };
}

/** A team lead stuck on a permission prompt: Escape, a resend, then the tell to the EM. */
async function stalledPromptRun(): Promise<Ran> {
  const clock = new FakeClock(1_000);
  const store = fileStore(clock);
  insertOpen(store, {
    session_id: "tl-id",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "tl:p",
    cwd: "/w",
    status: "running",
    started_at: 1_000,
  });
  store.addMessage({ kind: "session-tell", type: "message", from: "em", to: "tl:p", text: "go" });
  class Fake extends StubRunner {
    override async idle() {
      return ok(200);
    }
    override async pane() {
      return ok("Do you want to proceed?");
    }
    override async sendKeys() {
      return ok(undefined);
    }
  }
  const runner = new Fake();
  const after = store.maxMessageId();
  for (let i = 0; i < 3; i++) await nudgeStalledPrompts({ store, runner, tell: storeTell(store) });
  return { store, after };
}

export const SESSIONS_SITES: Site[] = [
  {
    id: "sessions/lifecycle.ts:restoreFromLiveList:wait-ended",
    rows: row("wait-ended", "eng:A-1"),
    run: async (): Promise<Ran> => {
      const store = fileStore(new FakeClock(100 * HOUR));
      const s = addSession(store, {
        n: 1,
        name: "eng:A-1",
        card_id: "A-1",
        project: "p",
        machine: "w1",
      });
      store.recordSessionExit(s.session_id, null);
      const gone = store.getSession(s.session_id);
      if (gone === null) throw new Error("no row");
      const after = store.maxMessageId();
      restoreFromLiveList(store, gone, "continue");
      return { store, after };
    },
  },
  {
    id: "sessions/stalled-verify.ts:tellStalledVerifies:verify-stalled-em,verify-stalled-lead",
    rows: [
      { kind: "verify-stalled-lead", to: "tl:p", state: "pending" },
      { kind: "verify-stalled-em", to: "em", state: "pending" },
    ],
    run: async (): Promise<Ran> => {
      const clock = new FakeClock(100 * HOUR);
      const store = fileStore(clock);
      addSession(store, { n: 1, name: "eng:A-1", card_id: "A-1", project: "p", machine: "hq" });
      addSession(store, { n: 2, name: "eng:B-1", card_id: "B-1", project: null, machine: "hq" });
      const runner = new StubRunner();
      runner.idle = async () => ok<number | null>(600);
      const after = store.maxMessageId();
      await tellStalledVerifies({ store, runner, clock, lockDir: tempDir() }, () => false);
      return { store, after };
    },
  },
  {
    id: "sessions/idle-stop.ts:tell:idle-stop-ask",
    rows: row("idle-stop-ask", "tl:p1"),
    run: idleStopRun,
  },
  {
    id: "sessions/lifecycle.ts:blockAfterSkips:hosts-refused-em,hosts-refused-lead",
    only: ["hosts-refused-em", "hosts-refused-lead"],
    // The em variant is for a session with no project; this test world has none.
    rows: [{ kind: "hosts-refused-lead", to: "tl:p1", state: "pending" }],
    run: hostsRefusedRun,
  },
  {
    id: "sessions/lifecycle.ts:tellPointerExhausted:pointer-exhausted-em,pointer-exhausted-lead",
    rows: [
      { kind: "pointer-exhausted-lead", to: "tl:p", state: "pending" },
      { kind: "pointer-exhausted-em", to: "em", state: "pending" },
    ],
    only: ["pointer-exhausted-em", "pointer-exhausted-lead"],
    run: pointerExhaustedRun,
  },
  {
    id: "sessions/lifecycle.ts:tellDraftRefusal:draft-refused-em,draft-refused-lead",
    rows: [
      { kind: "draft-refused-lead", to: "tl:p", state: "pending" },
      { kind: "draft-refused-em", to: "em", state: "pending" },
    ],
    only: ["draft-refused-em", "draft-refused-lead"],
    run: draftRefusedRun,
  },
  {
    id: "sessions/stalled-prompt.ts:act:prompt-stalled",
    rows: row("prompt-stalled", "em"),
    only: "prompt-stalled",
    run: stalledPromptRun,
  },
];
