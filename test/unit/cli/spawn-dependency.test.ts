import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import type { CardStage } from "../../../src/core/card-stage.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { err, type Result } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionError, SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [
  { id: "s-backlog", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
  { id: "s-shipped", name: "Shipped" },
  { id: "s-duplicate", name: "Duplicate", type: "canceled" },
];
const BODY = "## Goal\n\ng\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: it works\n";

const connection = (team: string, env: string, done: string) => ({
  kind: "linear",
  workspace: "w",
  team,
  api_key_env: env,
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done },
});

/** Records the sessions it is asked to start, then fails the start. */
class RecordingRunner extends StubRunner {
  readonly specs: SessionSpec[] = [];

  override async start(spec?: SessionSpec): Promise<Result<SessionRef, SessionError>> {
    if (spec !== undefined) this.specs.push(spec);
    return err({ kind: "start-failed", detail: "recorded" });
  }
}

function setup(opts: { maxEngineers?: number; projects?: boolean; projectCap?: number } = {}) {
  const home = tempDir("devd-deps-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      connections: {
        one: connection("A", "KEY_ONE", "Done"),
        two: connection("B", "KEY_TWO", "Shipped"),
      },
      projects: {
        P: {
          repo: "/p",
          connection: "one",
          ...(opts.projectCap === undefined ? {} : { max_engineers: opts.projectCap }),
        },
        Q: { repo: "/q", connection: "two" },
      },
      ...(opts.maxEngineers === undefined ? {} : { maxEngineers: opts.maxEngineers }),
    }),
  );
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "Todo", "Work card", BODY);
  const other = new FakeTracker(STATES);
  other.put("B-1", "Todo", "Work card in Q", BODY);
  const { factory } = fakeFactory({ one: tracker, two: other });
  const clock = new FakeClock(5_000);
  const runner = new RecordingRunner();
  const dbPath = join(home, ".devd", "devd.db");
  const withStore = <T>(fn: (s: Store) => T): T => {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return fn(opened.value);
    } finally {
      opened.value.close();
    }
  };
  withStore((s) => {
    for (const card of ["w_A-1", "w_B-1"])
      s.addSpecReview({
        card_id: card,
        round: 1,
        verdict: "PASS",
        reply: "VERDICT: PASS",
        draft: BODY,
        draft_sha256: createHash("sha256").update(BODY).digest("hex"),
      });
    seedSpecState(s, "w_A-1", "PASS", BODY, "Work card");
    seedSpecState(s, "w_B-1", "PASS", BODY, "Work card in Q");
  });
  async function cli(argv: readonly string[], env: Record<string, string> = {}) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, KEY_ONE: "k1", KEY_TWO: "k2", ...env },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: whichAll,
      probe: fakeProbe(),
      version: TEST_VERSION,
      preflightFailures: async () => [],
      tracker: factory,
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: () => NO_GIT,
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => "",
    };
    return { code: await main(argv, deps), out, err };
  }
  const rows = () => withStore((s) => s.listSessions());
  return { tracker, other, home, runner, cli, rows, withStore };
}

const SPAWN = ["spawn", "engineer", "--card", "A-1", "--project", "P"];

function row(n: number, over: Partial<NewSession> & { verifier?: true } = {}): NewSession {
  return {
    session_id: `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`,
    name: `eng:A-${n + 10}`,
    role: "engineer",
    card_id: `A-${n + 10}`,
    project: "P",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1_000 + n,
    ...over,
  };
}

/** The checks passed: the Engineer spawn went on to make its worktree, which fails here. */
function reachedStart(res: { err: string }) {
  expect(res.err).toContain("could not make the card's worktree");
  expect(res.err).not.toContain("refused");
}

/** Nothing was created: no row, no session started, no worktree. */
function nothingCreated(t: ReturnType<typeof setup>, rows = 0) {
  expect(t.rows()).toHaveLength(rows);
  expect(t.runner.specs).toHaveLength(0);
  expect(existsSync(join(t.home, ".devd", "worktrees"))).toBe(false);
}

const readLinks = (t: ReturnType<typeof setup>) =>
  t.tracker.calls.filter((c) => c.op === "blockedBy").length;

describe("devd spawn engineer: base cards", () => {
  test("selects the TL's project before the dependency refusal", async () => {
    const t = setup();
    t.withStore((s) =>
      s.insertSession(
        row(1, { session_id: "tl-q", name: "tl:Q", role: "tl", card_id: null, project: "Q" }),
      ),
    );
    t.other.put("B-2", "In Progress", "Base");
    t.other.links.push({ blocker: "B-2", blocked: "B-1" });
    const result = await t.cli(["spawn", "engineer", "--card", "B-1"], { DEVD_SESSION_ID: "tl-q" });
    expect(result.code).toBe(1);
    expect(result.err).toContain("B-1 waits for B-2");
    expect(t.other.calls.some((c) => c.op === "blockedBy")).toBe(true);
    expect(t.tracker.calls).toHaveLength(0);
    expect(t.runner.specs).toHaveLength(0);
  });

  test("a base that is not Done refuses and names the base and its state", async () => {
    const t = setup();
    t.tracker.put("A-2", "In Progress", "Base");
    t.tracker.links.push({ blocker: "A-2", blocked: "A-1" });
    const res = await t.cli(SPAWN);
    expect(res.code).toBe(1);
    expect(res.err).toBe(
      "devd spawn: refused: card A-1 waits for A-2 (In Progress); nothing was created\n",
    );
    nothingCreated(t);
  });

  test("some bases Done and some not: one line for each unmet base only", async () => {
    const t = setup();
    t.tracker.put("A-2", "Done", "Done base");
    t.tracker.put("A-3", "Todo", "Open base");
    t.tracker.put("A-4", "In Review", "Review base");
    for (const b of ["A-2", "A-3", "A-4"]) t.tracker.links.push({ blocker: b, blocked: "A-1" });
    const res = await t.cli(SPAWN);
    expect(res.code).toBe(1);
    expect(res.err).toBe(
      "devd spawn: refused: card A-1 waits for A-3 (Todo); nothing was created\n" +
        "devd spawn: refused: card A-1 waits for A-4 (In Review); nothing was created\n",
    );
  });

  test("bases that are all Done, or none, do not refuse", async () => {
    const none = setup();
    reachedStart(await none.cli(SPAWN));
    expect(readLinks(none)).toBe(1);
    const done = setup();
    done.tracker.put("A-2", "Done", "Base");
    done.tracker.links.push({ blocker: "A-2", blocked: "A-1" });
    const res = await done.cli(SPAWN);
    reachedStart(res);
    expect(readLinks(done)).toBe(1);
  });

  test("a state of another name that is completed does not count as the done state", async () => {
    const t = setup();
    t.tracker.put("A-2", "Backlog", "Base", "", {
      state: { id: "x", name: "Done Soon", type: "completed" },
    });
    t.tracker.links.push({ blocker: "A-2", blocked: "A-1" });
    const res = await t.cli(SPAWN);
    expect(res.err).toContain("waits for A-2 (Done Soon)");
  });

  test("each project's configured done name decides, not another project's", async () => {
    const q = ["spawn", "engineer", "--card", "B-1", "--project", "Q"];
    const t = setup();
    // Project Q ends in "Shipped": a base in "Done" is unmet there.
    t.other.put("B-2", "Done", "Base");
    t.other.links.push({ blocker: "B-2", blocked: "B-1" });
    expect((await t.cli(q)).err).toContain("waits for B-2 (Done)");
    t.other.put("B-2", "Shipped", "Base");
    reachedStart(await t.cli(q));
    // Project P ends in "Done": a base in "Shipped" is unmet there.
    t.tracker.put("A-2", "Shipped", "Base");
    t.tracker.links.push({ blocker: "A-2", blocked: "A-1" });
    expect((await t.cli(SPAWN)).err).toContain("waits for A-2 (Shipped)");
  });

  test("a failed read of the links does not refuse", async () => {
    const t = setup();
    t.tracker.put("A-2", "Todo", "Base");
    t.tracker.links.push({ blocker: "A-2", blocked: "A-1" });
    t.tracker.failOps.add("blockedBy");
    reachedStart(await t.cli(SPAWN));
    expect(readLinks(t)).toBe(1);
  });

  test("a release card waits for no base", async () => {
    const t = setup();
    t.tracker.put("A-1", "Todo", "Release 1.2.3", BODY);
    t.withStore((s) => seedSpecState(s, "w_A-1", "PASS", BODY, "Release 1.2.3"));
    t.tracker.put("A-2", "Todo", "Base");
    t.tracker.links.push({ blocker: "A-2", blocked: "A-1" });
    reachedStart(await t.cli(SPAWN));
    expect(readLinks(t)).toBe(0);
  });

  test("the existing refusals keep their text", async () => {
    const t = setup();
    t.tracker.put("A-1", "Done", "Work card", BODY);
    const res = await t.cli(SPAWN);
    expect(res.err).toBe(
      'devd spawn: refused: card A-1 is in Done; an explicit decision needs --override --reason "<text>"; nothing was created\n',
    );
  });

  test("a card in a state the tracker types canceled is refused, whatever its name", async () => {
    const t = setup();
    t.tracker.put("A-1", "Duplicate", "Work card", BODY);
    const res = await t.cli(SPAWN);
    expect(res.err).toBe(
      'devd spawn: refused: card A-1 is in Duplicate; an explicit decision needs --override --reason "<text>"; nothing was created\n',
    );
    nothingCreated(t);
  });
});

describe("devd spawn engineer: the project cap", () => {
  test("at the project cap the spawn is refused with a text that names it", async () => {
    const t = setup({ maxEngineers: 10, projectCap: 3 });
    t.withStore((s) => {
      for (const n of [1, 2, 3]) s.insertSession(row(n));
    });
    const res = await t.cli(SPAWN);
    expect(res.code).toBe(1);
    expect(res.err).toBe(
      "devd spawn: refused: project cap 3 reached for P (3 Engineers run); nothing was created\n",
    );
    nothingCreated(t, 3);
  });

  test("below the project cap the spawn is not refused", async () => {
    const t = setup({ maxEngineers: 10, projectCap: 3 });
    t.withStore((s) => {
      for (const n of [1, 2]) s.insertSession(row(n));
    });
    reachedStart(await t.cli(SPAWN));
  });

  test("a project with no cap is not held by another project's cap", async () => {
    const t = setup({ maxEngineers: 10, projectCap: 3 });
    t.withStore((s) => {
      for (const n of [1, 2, 3]) s.insertSession(row(n));
    });
    reachedStart(await t.cli(["spawn", "engineer", "--card", "B-1", "--project", "Q"]));
  });
});

describe("devd spawn engineer: the Engineer cap", () => {
  test("at the cap the spawn is refused with a text that names the cap", async () => {
    const t = setup({ maxEngineers: 2 });
    t.withStore((s) => {
      s.insertSession(row(1));
      s.insertSession(row(2));
    });
    const res = await t.cli(SPAWN);
    expect(res.code).toBe(1);
    expect(res.err).toBe(
      "devd spawn: refused: engineer cap 2 reached (2 Engineers run); nothing was created\n",
    );
    nothingCreated(t, 2);
  });

  test("below the cap the spawn is not refused", async () => {
    const t = setup({ maxEngineers: 2 });
    t.withStore((s) => s.insertSession(row(1)));
    reachedStart(await t.cli(SPAWN));
  });

  test("a gone session and a non-Engineer session do not count", async () => {
    const t = setup({ maxEngineers: 2 });
    t.withStore((s) => {
      s.insertSession(row(1, { status: "gone" }));
      s.insertSession(row(2, { role: "tl", name: "tl:P", card_id: null }));
      s.insertSession(row(3));
    });
    reachedStart(await t.cli(SPAWN));
  });

  test("a running verifier on HQ does not count against the cap", async () => {
    const t = setup({ maxEngineers: 2 });
    t.withStore((s) => {
      s.insertSession(row(1));
      s.insertSession(row(2, { verifier: true, name: "ver:B-2" }));
    });
    reachedStart(await t.cli(SPAWN));
  });

  test("a verifier spawn is not refused by the Engineer cap", async () => {
    const t = setup({ maxEngineers: 2 });
    t.withStore((s) => {
      s.insertSession(row(1));
      s.insertSession(row(2));
    });
    const res = await t.cli([...SPAWN, "--verifier"]);
    expect(res.err).not.toContain("engineer cap");
  });

  test("a nondefault cap is honored", async () => {
    const t = setup({ maxEngineers: 1 });
    t.withStore((s) => s.insertSession(row(1)));
    const res = await t.cli(SPAWN);
    expect(res.err).toContain("engineer cap 1 reached");
  });

  test("a release card is not refused by the cap", async () => {
    const t = setup({ maxEngineers: 1 });
    t.withStore((s) => s.insertSession(row(1)));
    t.tracker.put("A-1", "Todo", "Release 1.2.3", BODY);
    t.withStore((s) => seedSpecState(s, "w_A-1", "PASS", BODY, "Release 1.2.3"));
    const release = await t.cli(SPAWN);
    reachedStart(release);
  });

  test("the cap still applies when the card cannot be read", async () => {
    const t = setup({ maxEngineers: 1 });
    t.withStore((s) => s.insertSession(row(1)));
    t.tracker.failWith = { kind: "request-failed", detail: "down" };
    const res = await t.cli(SPAWN);
    expect(res.err).toContain("engineer cap 1 reached");
  });
});

/** Gives A-1 a `cards` row with a merge time. */
function land(t: ReturnType<typeof setup>) {
  t.withStore((s) =>
    s.insertCardIfMissing({
      card_id: CardId.parse("w_A-1"),
      repo: "r",
      card_class: null,
      spawn_time: null,
      merge_time: 5,
      wall_time_ms: null,
      input_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      output_tokens: null,
    }),
  );
}

describe("devd spawn engineer: a reopened landed card", () => {
  const cases: [string, CardStage][] = [
    ["In Progress", "in_progress"],
    ["Todo", "todo"],
  ];
  for (const [state, stage] of cases) {
    test(`a landed card in ${state} passes every check and reaches the worktree step`, async () => {
      const t = setup();
      t.tracker.put("A-1", state, "Work card", BODY);
      land(t);
      t.withStore((s) => s.setCardStage("w_A-1", s.cardStage("w_A-1"), stage, "seed"));
      reachedStart(await t.cli(SPAWN));
    });
  }

  test("a landed card in the done state of its project is refused", async () => {
    const t = setup();
    t.tracker.put("A-1", "Done", "Work card", BODY);
    land(t);
    expect((await t.cli(SPAWN)).err).toContain("card A-1 is in Done");
    nothingCreated(t);
  });

  test("a custom terminal mapping still requires a landed card to be explicitly reopened", async () => {
    const t = setup();
    t.other.put("B-1", "Done", "Work card in Q", BODY);
    t.withStore((s) =>
      s.insertCardIfMissing({
        card_id: CardId.parse("w_B-1"),
        repo: "r",
        card_class: null,
        spawn_time: null,
        merge_time: 5,
        wall_time_ms: null,
        input_tokens: null,
        cache_read_tokens: null,
        cache_creation_tokens: null,
        output_tokens: null,
      }),
    );
    t.withStore((s) => s.setCardStage("w_B-1", s.cardStage("w_B-1"), "done", "seed"));
    const args = ["spawn", "engineer", "--card", "B-1", "--project", "Q"];
    expect((await t.cli(args)).err).toContain("card B-1 is Done after landing");
    nothingCreated(t);
    t.other.put("B-1", "Shipped", "Work card in Q", BODY);
    expect((await t.cli(args)).err).toContain("card B-1 is in Shipped");
  });

  test("a failed tracker read keeps the refusal and creates nothing", async () => {
    const t = setup();
    land(t);
    // A landed card at `in_review` is not reopened; the failed read changes nothing.
    t.withStore((s) => s.setCardStage("w_A-1", s.cardStage("w_A-1"), "in_review", "seed"));
    t.tracker.failWith = { kind: "request-failed", detail: "down" };
    expect((await t.cli(SPAWN)).err).toContain("refused");
    nothingCreated(t);
  });

  test("a project with no connection keeps the refusal and creates nothing", async () => {
    const t = setup();
    land(t);
    writeFileSync(
      join(t.home, ".devd", "config.json"),
      JSON.stringify({ claude_model: "claude-opus-5-5", projects: { P: { repo: "/p" } } }),
    );
    expect((await t.cli(SPAWN)).err).toContain("refused");
    nothingCreated(t);
  });
});
