/**
 * A card that `devd card move ready` accepts is accepted by `devd spawn` too: the Engineer
 * start makes a real git worktree, so this is an integration test.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import type { Clock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSlotPorts } from "../../helpers/fake-slot-ports.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "../../helpers/preflight.ts";
import { realClock } from "../../helpers/race.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Each start makes git children, each killed at its 60 s deadline.
setDefaultTimeout(8 * 12 * 60_000 + 30_000);

const STATES = ["Backlog", "Todo", "In Progress", "In Review", "Done"].map((name) => ({
  id: `s-${name}`,
  name,
}));
const connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "KEY",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

const output = (stdout = ""): RunOutput => ({
  pid: 1,
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout,
  stderr: "",
  truncated: false,
  durationMs: 1,
});

/** Runs nothing; keeps the systemd-run requests. The unit is up once systemd-run was called. */
function fakeExec(launches: RunRequest[]) {
  return async (req: RunRequest) => {
    if (req.cmd === "systemd-run") launches.push(req);
    if (req.cmd === "systemctl") return ok(output(launches.length > 0 ? "active\n" : "inactive\n"));
    return ok(output(req.cmd === "claude" ? "1.0.0\n" : ""));
  };
}

async function world(clock: Clock = new SupervisedClock(1_000_000)) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  mkdirSync(join(home, ".claude"));
  const repo = await GitRepo.create({ "README.md": "one\n" }, tempDir());
  writeRepoConfig(repo.dir);
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      connections: { one: connection },
      projects: { p1: { repo: repo.dir, connection: "one" } },
    }),
  );
  const tracker = new FakeTracker(STATES);
  const criteria = "## Goal\n\ng\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: it works\n";
  tracker.put("A-1", "Backlog", "No base", criteria);
  tracker.put("A-2", "Done", "Merged base");
  tracker.put("A-3", "Backlog", "Merged base card", criteria);
  tracker.links.push({ blocker: "A-2", blocked: "A-3" });
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  for (const [card, description] of tracker.descriptions)
    specPass(opened.value, card, description, tracker.cards.get(card)?.title);
  opened.value.close();
  const logger = new MemoryLogger(clock);
  const launches: RunRequest[] = [];
  const box = { dir: tempDir(), ports: new FakeSlotPorts() };

  async function cli(argv: readonly string[], env: CliDeps["env"] = {}) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      cwd: repo.dir,
      env: {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        PATH: "/usr/bin:/bin",
        HOME: home,
        KEY: "k",
        DEVD_BOX_DIR: box.dir,
        DEVD_BOX_MAX_CHILDREN: "9",
        DEVD_STARTUP_POLL_MS: "10",
        ...env,
      },
      which: whichAll,
      probe: fakeProbe(),
      version: TEST_VERSION,
      tracker: fakeFactory({ one: tracker }).factory,
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: storedVerifyResults,
      git: gitRunner,
      codeHost: () => {
        throw new Error("not used");
      },
      slotPorts: () => box.ports,
      runner: (d) => {
        return createClaudeRunner({
          ...d,
          logger,
          exec: fakeExec(launches),
        });
      },
      readStdin: async () => "",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
    };
    const code = await main(argv, deps);
    return { code, out, err: errText };
  }

  return { cli, launches, tracker, home, clock };
}

describe("devd spawn accepts a card that devd card move ready accepted", () => {
  for (const card of ["A-1", "A-3"]) {
    test(`${card}: the move to Ready succeeds, then spawn exits 0 and starts an Engineer`, async () => {
      const w = await world();
      const moved = await w.cli(["card", "move", card, "ready", "--project", "p1"]);
      expect(moved.code).toBe(0);
      expect(w.tracker.cards.get(card)?.state.name).toBe("Todo");
      const spawned = await w.cli(["spawn", "engineer", "--card", card]);
      expect(spawned.err).toBe("");
      expect(spawned.code).toBe(0);
      expect(w.launches).toHaveLength(1);
    });
  }
});

test("devd run reconnects to the same local Engineer", async () => {
  // Concurrent launches require wall time for the shared lock wait.
  const w = await world(realClock);
  const card = "A-1";
  const moved = await w.cli(["card", "move", card, "ready", "--project", "p1"]);
  expect(moved.code).toBe(0);
  const command = ["run", card, "--project", "p1"];

  const attempts = await Promise.all([w.cli(command), w.cli(command)]);
  const launched = attempts.find((attempt) => attempt.out.includes("hq/eng:A-1"));
  const concurrent = attempts.find((attempt) => attempt !== launched);
  expect(launched).toMatchObject({ code: 0, err: "" });
  if (concurrent?.code === 0) {
    expect(concurrent.out).toMatch(/^Engineer .+: running\n$/);
  } else {
    expect(concurrent).toMatchObject({ code: 1 });
    expect(concurrent?.err).toContain("an Engineer already runs for card A-1");
  }
  expect(w.launches).toHaveLength(1);

  const reconnected = await w.cli(command);
  expect(reconnected.err).toBe("");
  expect(reconnected.code).toBe(0);
  expect(reconnected.out).toMatch(/^Engineer .+: running\n$/);
  expect(w.launches).toHaveLength(1);
});

test("devd run reconnects to an authenticated question and answers it once", async () => {
  const w = await world();
  const scope = ["run", "A-1", "--project", "p1"];
  expect((await w.cli(["card", "move", "A-1", "ready", "--project", "p1"])).code).toBe(0);
  expect((await w.cli(scope)).code).toBe(0);

  const opened = Store.open(join(w.home, ".devd", "devd.db"), w.clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  try {
    const engineer = store.engineerSessionsOfCard("A-1", "p1")[0];
    if (engineer === undefined) throw new Error("missing Engineer");
    const session = engineer.session_id;
    const asked = await w.cli(["ask", "tl", "Which staging fixture?"], {
      DEVD_SESSION_ID: session,
      DEVD_SESSION_SECRET: readFileSync(
        join(w.home, ".devd", "locks", `secret-${session}`),
        "utf8",
      ),
    });
    expect(asked.err).toBe("");
    expect(asked.code).toBe(0);
    const pending = store.pendingMessages(["owner"]);
    expect(pending).toHaveLength(1);
    const id = String(pending[0]?.id);
    const first = await w.cli(scope);
    expect(first.out).toBe(`Question ${id}: Which staging fixture?\n`);
    expect((await w.cli(scope)).out).toBe(first.out);
    expect((await w.cli(["run", "A-3", "--project", "p1", "--answer", id, "wrong"])).code).toBe(1);
    expect((await w.cli([...scope, "--answer", id, "Use fixture A"])).code).toBe(0);
    expect((await w.cli([...scope, "--answer", id, "duplicate"])).code).toBe(0);
    expect(store.pendingMessages(["owner"])).toHaveLength(0);
    const replies = store
      .pendingMessages([session])
      .filter((message) => message.reply_to === Number(id));
    expect(replies.map((reply) => reply.text)).toEqual(["Use fixture A"]);
  } finally {
    store.close();
  }
});
