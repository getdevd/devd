import { setBareIdCompat } from "../../../src/core/card-namespaces.ts";
/** Two workspaces that share the team key AGX start one Engineer each through the real spawn path. */

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import type { Clock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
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
import { specPass } from "../../helpers/spec-pass.ts";
import { dumpStore } from "../../helpers/store-dump.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

// These tests run with the card keys on: the preload turns the bare-id compat path on.
beforeAll(() => setBareIdCompat(false));
afterAll(() => setBareIdCompat(true));

// One spawn (git children cut at 60 s each, none waits) and one stage 1 verify.
setDefaultTimeout(30_000);

const STATES = ["Backlog", "Todo", "In Progress", "In Review", "Done"].map((name) => ({
  id: `s-${name}`,
  name,
}));
const states = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const personal = {
  kind: "linear",
  workspace: "lower-workspace",
  team: "AGX",
  api_key_env: "KEY",
  states,
};
const acmeco = { kind: "linear", workspace: "acme-ai", team: "AGX", api_key_env: "KEY", states };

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
  const r1 = await GitRepo.create({ "README.md": "one\n" }, tempDir());
  const r2 = await GitRepo.create({ "README.md": "two\n" }, tempDir());
  writeRepoConfig(r1.dir);
  writeRepoConfig(r2.dir);
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      connections: { personal, acmeco },
      projects: {
        devd: { repo: r1.dir, connection: "personal" },
        alpha: { repo: r2.dir, connection: "acmeco" },
      },
    }),
  );
  const repo = r1;
  const criteria = "## Goal\n\ng\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: it works\n";
  const trackerP = new FakeTracker(STATES);
  const trackerF = new FakeTracker(STATES);
  trackerP.put("AGX-4", "Todo", "The personal card", criteria);
  trackerF.put("AGX-4", "Todo", "The acmeco card", criteria);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  specPass(
    opened.value,
    "lower-workspace_AGX-4",
    trackerP.descriptions.get("AGX-4") ?? "",
    trackerP.cards.get("AGX-4")?.title,
  );
  specPass(
    opened.value,
    "acme-ai_AGX-4",
    trackerF.descriptions.get("AGX-4") ?? "",
    trackerF.cards.get("AGX-4")?.title,
  );
  opened.value.close();
  const logger = new MemoryLogger(clock);
  const launches: RunRequest[] = [];
  const box = { dir: tempDir(), ports: new FakeSlotPorts() };

  async function cli(argv: readonly string[], env: CliDeps["env"] = {}, cwd = repo.dir) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      cwd,
      env: {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        PATH: "/usr/bin:/bin",
        HOME: home,
        KEY: "k",
        DEVD_BOX_DIR: box.dir,
        DEVD_BOX_MAX_CHILDREN: "9",
        ...env,
      },
      which: whichAll,
      probe: fakeProbe(),
      version: TEST_VERSION,
      tracker: fakeFactory({ personal: trackerP, acmeco: trackerF }).factory,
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

  return { cli, launches, home, clock, r1, r2 };
}

test("two cards with one bare id start side by side under their own keys", async () => {
  const w = await world();
  const one = await w.cli(["spawn", "engineer", "--card", "AGX-4", "--project", "devd"]);
  expect(one.err).toBe("");
  expect(one.code).toBe(0);
  const two = await w.cli(
    ["spawn", "engineer", "--card", "AGX-4", "--project", "alpha"],
    {},
    w.r2.dir,
  );
  expect(two.err).toBe("");
  expect(two.code).toBe(0);
  const opened = Store.open(join(w.home, ".devd", "devd.db"), w.clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  try {
    const live = store
      .liveSessions()
      .map((s) => s.name)
      .sort();
    expect(live).toEqual(["eng:acme-ai_AGX-4", "eng:lower-workspace_AGX-4"]);
    expect(store.getCard(CardId.parse("lower-workspace_AGX-4"))?.repo).toBe(w.r1.dir);
    expect(store.getCard(CardId.parse("acme-ai_AGX-4"))?.repo).toBe(w.r2.dir);
    expect(store.getWorktree("lower-workspace_AGX-4", "hq")?.path).toBe(
      join(w.r1.dir, ".devd", "worktrees", "lower-workspace_AGX-4"),
    );
    expect(store.getWorktree("acme-ai_AGX-4", "hq")?.path).toBe(
      join(w.r2.dir, ".devd", "worktrees", "acme-ai_AGX-4"),
    );
    store.appendEvent("card.landed", { card: "acme-ai_AGX-4" });
    expect(store.eventExists("card.landed", { card: "acme-ai_AGX-4" })).toBe(true);
    expect(store.eventExists("card.landed", { card: "lower-workspace_AGX-4" })).toBe(false);
  } finally {
    store.close();
  }
});

test("a generated worktree path that another row holds is refused, then used once the row is gone", async () => {
  const w = await world();
  const dbPath = join(w.home, ".devd", "devd.db");
  const path = join(w.r1.dir, ".devd", "worktrees", "lower-workspace_AGX-4");
  const seed = Store.open(dbPath, w.clock);
  if (!seed.ok) throw new Error(seed.error.kind);
  seed.value.recordWorktree({
    card_id: "unresolved_AGX-7",
    machine: "hq",
    path,
    branch: "devd/AGX-7",
    created_at: 1,
  });
  seed.value.close();
  const before = dumpStore(dbPath);
  const refused = await w.cli(["spawn", "engineer", "--card", "AGX-4", "--project", "devd"]);
  expect(refused.code).not.toBe(0);
  expect(refused.err + refused.out).toContain("unresolved_AGX-7");
  expect(existsSync(path)).toBe(false);
  expect(dumpStore(dbPath)).toEqual(before);
  const db = new Database(dbPath);
  db.query("DELETE FROM worktrees WHERE card_id = 'unresolved_AGX-7'").run();
  db.close();
  const again = await w.cli(["spawn", "engineer", "--card", "AGX-4", "--project", "devd"]);
  expect(again.err).toBe("");
  expect(again.code).toBe(0);
  expect(existsSync(path)).toBe(true);
});
