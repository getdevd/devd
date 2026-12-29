/** A stop of an Engineer whose landing a live check sent back ends through the normal resume. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000e1";
const T0 = 1_800_000_000_000;
const MIN = 60_000;
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const COMMIT2 = "fedcba9876543210fedcba9876543210fedcba98";

/** One running Engineer of card A-1; `pass` runs the rules of the project p once, a minute later. */
function world() {
  const dir = tempDir("devd-level-");
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".devd"), { recursive: true });
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["true"],
      test: ["true"],
      test_report: "junit.xml",
      pmv_environment: { name: "local", base_url: "http://127.0.0.1:9", version_path: "/version" },
    }),
  );
  const configPath = join(dir, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      projects: {
        p: { repo },
      },
    }),
  );
  const loaded = loadConfig(configPath);
  if (!loaded.ok) throw new Error("config");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = new StubRunner();
  insertOpen(store, {
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: ID,
    cwd: dir,
    status: "running",
    started_at: 1_000,
  });
  runner.status_.set(ID, "running");
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const ctx: TickCtx = {
    config: loaded.value,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { K: "k" },
    seams: {
      scan: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ rows: [] }),
        stderr: "",
      }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
      httpGet: async () => ({ status: 200, body: "no commit here" }),
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const pass = async (minutes = 1) => {
    clock.advance(minutes * MIN);
    await produceRules("p", ctx);
  };

  return { store, clock, runner, ctx, pass, dir };
}
type World = ReturnType<typeof world>;

const closedEvents = (w: World) => w.store.eventsOfKind("tick.stop-closed");

/** A wait of the given kind that the Engineer stops for; `end` makes it hold. */
type Wait = { until: (w: World) => string; end: (w: World) => void };
let askId = 0;
const reply: Wait = {
  until: (w) => {
    askId = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: ID,
      to: "tl:p",
      text: "which way?",
    });
    return `reply:${askId}`;
  },
  end: (w) => {
    w.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "tl:p",
      to: ID,
      text: "go",
      reply_to: askId,
    });
  },
};
const rehearsal: Wait = {
  until: () => "rehearsal:A-1",
  end: (w) => {
    const request = w.store.appendEvent("rehearsal.requested", {
      card: "A-1",
      session: ID,
      checks: [{ n: 1, hash: "h", files: {} }],
      commits: [{ repo: null, commit: COMMIT }],
      frame: "f",
    });
    w.store.appendEvent("rehearsal.result", {
      card: "A-1",
      request,
      session: ID,
      ended: "no-report",
      entries: [],
      checks: [],
      frame: "f",
    });
  },
};
const command: Wait = {
  until: () => "command:verify",
  end: (w) => {
    w.store.appendEvent("command.ok", { card: "A-1", command: "verify" });
  },
};

/** Stops the Engineer for `wait`, and returns the stop event. */
async function stopped(w: World, wait: Wait) {
  const until = wait.until(w);
  w.store.setWait(ID, "waiting", null, until);
  await w.pass();
  const [stop] = w.store.eventsOfKind("tick.wait-stop");
  if (stop === undefined) throw new Error("no stop");
  return { stop, until };
}

describe("a stop of a card that a live check sent back", () => {
  const waits: [string, Wait][] = [
    ["a reply", reply],
    ["a command", command],
    ["a rehearsal", rehearsal],
  ];
  for (const [name, wait] of waits) {
    test(`is resumed once when ${name} ends, and no stop is closed`, async () => {
      const w = world();
      await stopped(w, wait);
      w.store.recordLanding(CardId.parse("A-1"), COMMIT);
      w.store.appendEvent("verify.sent-back", { card: "A-1", commit: COMMIT, round: 1 });
      wait.end(w);
      await w.pass();
      expect(w.runner.resumes).toEqual([ID]);
      expect(closedEvents(w)).toEqual([]);
      await w.pass();
      expect(w.runner.resumes).toEqual([ID]);
    });
  }

  test("a landed card that was not sent back is closed with card-landed", async () => {
    const w = world();
    await stopped(w, reply);
    w.store.recordLanding(CardId.parse("A-1"), COMMIT);
    w.store.setCardStage("A-1", w.store.cardStage("A-1"), "in_review", "test");
    reply.end(w);
    await w.pass();
    expect(closedEvents(w)).toHaveLength(1);
    expect(closedEvents(w)[0]?.data).toMatchObject({ reason: "card-landed" });
    expect(w.runner.resumes).toEqual([]);
  });

  test("a card that was sent back and landed again is not resumed", async () => {
    const w = world();
    await stopped(w, reply);
    w.store.recordLanding(CardId.parse("A-1"), COMMIT);
    w.store.appendEvent("verify.sent-back", { card: "A-1", commit: COMMIT, round: 1 });
    w.store.recordLanding(CardId.parse("A-1"), COMMIT2);
    w.store.setCardStage("A-1", w.store.cardStage("A-1"), "in_review", "test");
    reply.end(w);
    await w.pass();
    expect(closedEvents(w)).toHaveLength(1);
    expect(w.runner.resumes).toEqual([]);
  });
});
