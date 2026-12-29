import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { deliver, tellCommandWith } from "../../../src/cli/messages.ts";
import { typeIntoRow } from "../../../src/cli/pane-typing.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { type Clock, FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { type LifecycleDeps, recoverFor } from "../../../src/sessions/lifecycle.ts";
import { sessionsLock } from "../../../src/sessions/spawn.ts";
import { tellFailure } from "../../../src/tick/fail.ts";
import { newTally } from "../../../src/tick/pass.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { boxOf, EMPTY, STREAMING } from "../../helpers/pane-fixtures.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "a".repeat(40);
const CARD = "A-1";
const NONE: CommandResult = { exitCode: 0, stdout: '{"rows":[]}', stderr: "" };

const config: Config = {
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p: { repo: "/r", connection: "c" } },
};

/** A devd home with a gone TL row and a landed card whose pmv verdict is FAIL. */
function world(tlRow: "gone" | "live", clock: Clock = new FakeClock(1_800_000_000_000)) {
  const dir = tempDir();
  const home = join(dir, ".devd");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({ ...config, claude_model: "m" }));
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "tl-1",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: dir,
    status: "running",
    started_at: clock.now(),
  });
  // A blocked TL has no crash recovery before the failure notice is stored.
  if (tlRow === "gone") store.recordSessionExit("tl-1", "blocked");
  store.appendEvent("card.landed", { card: CARD, connection: "c" });
  store.recordLanding(CardId.parse(CARD), COMMIT);
  store.recordPmvVerdict(
    {
      card_id: CardId.parse(CARD),
      commit_sha: COMMIT,
      verdict: "FAIL",
      criteria: JSON.stringify([{ n: 1, verdict: "FAIL", evidence: "the check failed" }]),
    },
    { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
  );
  const calls = { recover: 0, deliver: 0 };
  const launched: number[] = [];
  const stubDeliver: typeof deliver = async (d, command, to) => {
    calls.deliver++;
    await deliver(d, command, to);
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: dir, DEVD_TEST_KEY: "k" },
    cwd: dir,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: fakeFactory({ c: new FakeTracker([]) }).factory,
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
    detachRecovery: (id) => launched.push(id),
    // Counts, then recovers for real: inside a tick pass that would wait on the held lock.
    recoverFor: async (address, life, env) => {
      calls.recover++;
      return recoverFor(address, life, env);
    },
    tick: {
      seams: {
        scan: async () => NONE,
        raiseCap: async () => NONE,
        spawn: async () => NONE,
        worker: {
          live: async () => ({
            ok: true,
            value: { result: "ok", sessions: [], foreign: [], load1: 0, cores: 1 },
          }),
          stopUnit: async () => ({ ok: true, value: { result: "stopped", session_id: "s" } }),
        },
      },
    },
  };
  /** `main`, except that `tell` delivers through the counting stub. */
  const run = (argv: readonly string[], d: CliDeps) =>
    argv[0] === "tell" ? tellCommandWith(stubDeliver)(argv.slice(1), d) : main(argv, d);
  const runner = new StubRunner();
  const life: LifecycleDeps = {
    store,
    clock,
    runner,
    lockDir: join(home, "locks"),
    rolesDir: join(dir, "roles"),
  };
  const messages = () => store.messagesOf(["tl:p"]);
  const emMessages = () => store.messagesOf(["em"]);
  const acts = () =>
    store
      .eventsOfKind("tick.act")
      .map((e) => String(e.data.key))
      .filter((k) => k.startsWith(`fail:${CARD}:pmv`));
  return { deps, run, life, runner, store, calls, launched, messages, emMessages, acts };
}

/**
 * A clock whose sleep yields one turn and moves time by the sleep, so a lock wait ends
 * by itself at the lock timeout: a recovery call cannot outlive the test.
 * `reached(n)` resolves once the lock wait has slept `n` times, which is the signal that
 * the call is waiting on the held lock.
 */
class SpinClock extends FakeClock {
  private sleeps = 0;
  private readonly waiters: { n: number; resolve: () => void }[] = [];
  reached(n: number): Promise<void> {
    if (this.sleeps >= n) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push({ n, resolve }));
  }
  override async sleep(ms: number): Promise<void> {
    this.sleeps++;
    this.advance(ms);
    for (const w of this.waiters) if (this.sleeps >= w.n) w.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

const turns = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

describe("recoverFor and spawn.lock", () => {
  test("does not return while the lock is held and returns after it is released", async () => {
    const clock = new SpinClock(1_800_000_000_000);
    const w = world("gone", clock);
    const held = await sessionsLock({ lockDir: w.life.lockDir, clock });
    if (!held.ok) throw new Error(held.error);
    let done = false;
    const call = recoverFor("tl:p", w.life, {}).then((r) => {
      done = true;
      return r;
    });
    try {
      // Two sleeps: the call waited, looked again and still found the lock held.
      // Bounded by turns, not time: a wait that never starts fails here, inside the try.
      const gave = turns(2_000).then(() => "gave up");
      expect(await Promise.race([clock.reached(2).then(() => "waiting"), gave])).toBe("waiting");
      expect(done).toBe(false);
    } finally {
      held.value.release();
      // The call ends once the lock is free, so this wait ends; a stuck call fails by the test timeout.
      await call;
    }
    expect(done).toBe(true);
  });
});

describe("a failure tell", () => {
  test("outside tick the failure is a blocker with no message until tick delivers it to the TL", async () => {
    const w = world("gone");
    const tell = (argv: readonly string[]) => w.run(argv, w.deps).then(() => NONE);
    await tellFailure(
      { store: w.store, tally: newTally(), failed: false, tell },
      "p",
      CARD,
      "pmv",
      "criterion 1: no environment",
    );
    expect(w.launched).toEqual([]);
    expect(w.calls.recover).toBe(0);
    expect(w.calls.deliver).toBe(0);
    expect(w.store.listBlockers()).toHaveLength(1);
    expect(w.messages()).toHaveLength(0);
    await tickPass(w.deps, config, w.life, w.run);
    expect(w.calls.recover).toBe(0);
    expect(w.calls.deliver).toBe(0);
    // The blocker is given to its TL once, as one message.
    expect(w.messages()).toHaveLength(1);
    expect(w.store.listBlockers()[0]?.tl_deliveries).toBe(1);
  });

  test("a later tick delivers the live TL's blocker message without acknowledging it", async () => {
    const w = world("live");
    const tell = (argv: readonly string[]) => w.run(argv, w.deps).then(() => NONE);
    await tellFailure(
      { store: w.store, tally: newTally(), failed: false, tell },
      "p",
      CARD,
      "pmv",
      "criterion 1: no environment",
    );
    expect(w.messages()).toHaveLength(0);
    await tickPass(w.deps, config, w.life, w.run);
    expect(w.messages()).toHaveLength(1);
    const id = w.messages()[0]?.id;
    if (id === undefined) throw new Error("missing failure notice");
    expect(w.calls.deliver).toBe(0);
    expect(w.messages()[0]?.acked_at).toBeNull();
    expect(w.acts()).toHaveLength(1);
    expect(w.calls.recover).toBe(0);
    w.store.setIdleSince("tl-1", w.deps.clock.now());
    const keys: ({ text: string } | "Enter" | "Escape" | "Down" | "Up")[] = [];
    let pane = STREAMING;
    w.runner.activity = async () => ({ ok: true, value: { quiet_s: 0, tool_running: false } });
    w.runner.pane = async () => ({ ok: true, value: pane });
    w.runner.sendKeys = async (_ref, key) => {
      if (key === undefined) throw new Error("missing key input");
      keys.push(key);
      pane = typeof key === "object" ? boxOf(key.text) : EMPTY;
      return { ok: true, value: undefined };
    };
    const life: LifecycleDeps = {
      ...w.life,
      waitsDir: join(w.life.rolesDir, "waits"),
      typeInto: async (row, text, onSubmitted) => {
        const result = await typeIntoRow(w.deps, w.store, w.runner, row, [], [], text, onSubmitted);
        return result === null ? null : "pane refused";
      },
    };
    await tickPass(w.deps, config, life, w.run);
    expect(keys).toEqual([]);
    expect(w.messages().map((m) => [m.id, m.acked_at])).toEqual([[id, null]]);
    pane = EMPTY;
    await tickPass(w.deps, config, life, w.run);
    expect(keys).toEqual([
      { text: `devd: new message ${id} from ${w.messages()[0]?.from_addr}; run devd inbox` },
      "Enter",
    ]);
    expect(w.messages().map((m) => [m.id, m.acked_at])).toEqual([[id, null]]);
    await tickPass(w.deps, config, life, w.run);
    expect(keys).toHaveLength(2);
  });
});
