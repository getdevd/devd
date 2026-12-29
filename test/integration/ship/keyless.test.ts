import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { Config } from "../../../src/core/config.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { followShip } from "../../../src/ship/follow.ts";
import { SHIP_DEADLINE_MS, type ShipDeps, shipCard } from "../../../src/ship/ship.ts";
import { openCardAccess } from "../../../src/trackers/cards.ts";
import type { HqStages } from "../../../src/trackers/stage.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { inClone } from "../../helpers/clone-config.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { ShipRepo, storeReview, storeVerify, withStore } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";

// A test runs up to ~120 git children in a row (a ship step is ~25, --follow runs four
// steps), each killed at its 60 s deadline, plus setup and cleanup.
setDefaultTimeout(120 * 60_000 + 60_000);

const config = {
  connections: {
    one: {
      kind: "linear",
      workspace: "personal",
      team: "A",
      api_key_env: "DEVD_TEST_KEY_ONE",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "/r/example-handle2/one", connection: "one" } },
};
const PASS_REPLY = { message: JSON.stringify({ verdict: "PASS", findings: [] }), usage: null };

/** A session's view: no tracker key, DEVD_SESSION_ID set, and a tracker that must never be built. */
async function setup(repoConfig: Record<string, unknown> = {}, saveText = true) {
  const repo = await ShipRepo.create();
  repo.config(repoConfig);
  await repo.commit(
    { "src/greet.ts": "export const greet = (n: string) => 'hi ' + n;\n" },
    "Add the greeting\n\nThe app greets by name.",
  );
  mkdirSync(join(repo.home, ".devd"), { recursive: true });
  writeFileSync(join(repo.home, ".devd", "config.json"), JSON.stringify(inClone(config, repo.dir)));
  const dbPath = join(repo.home, ".devd", "devd.db");
  const save = (description: string) =>
    withStore(dbPath, (s) =>
      s.saveCardText({
        card_id: LinearId.parse("A-1"),
        connection: "one",
        title: "Greet the user",
        description,
        saved_at: 1,
      }),
    );
  if (saveText) save("The app greets the user by name.");
  const clock = new SupervisedClock(10_000);
  const host = new FakeCodeHost(repo.remote, clock);
  const reviewer = new FakeReviewer(() => ok(PASS_REPLY));
  let trackerBuilt = 0;
  async function cli(argv: readonly string[], env: Record<string, string> = {}) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: {
        ...repo.env(),
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_SESSION_ID: "session-1",
        ...env,
      },
      cwd: repo.dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker: () => {
        trackerBuilt++;
        throw new Error("a keyless call must not build a tracker");
      },
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("these tests never start a session");
      },
      git: gitRunner,
      codeHost: host.factory(),
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out: out.trim(), err: errText };
  }
  async function pass() {
    const key = await repo.key();
    withStore(dbPath, (s) => {
      storeVerify(s, "A-1", key, true);
      storeReview(s, "A-1", key, "PASS");
    });
  }
  async function verify() {
    const key = await repo.key();
    withStore(dbPath, (s) => storeVerify(s, "A-1", key, true));
  }
  const pending = () => withStore(dbPath, (s) => s.eventsOfKind("card.moved").map((e) => e.data));
  return {
    repo,
    clock,
    host,
    reviewer,
    dbPath,
    cli,
    pass,
    verify,
    pending,
    save,
    built: () => trackerBuilt,
  };
}

describe("keyless review and ship", () => {
  test("review reads the saved text, calls no tracker and stores an in_review move", async () => {
    const t = await setup();
    t.save("Say hello with a comma, then the user's name.");
    await t.verify();
    const res = await t.cli(["review", "--card", "A-1", "--project", "p1"]);
    expect(res.code).toBe(0);
    expect(res.out).toStartWith("PASS");
    expect(t.reviewer.prompts).toHaveLength(1);
    expect(t.reviewer.prompts[0]).toContain("Greet the user");
    expect(t.reviewer.prompts[0]).toContain("Say hello with a comma, then the user's name.");
    expect(t.built()).toBe(0);
    expect(t.pending().map((p) => [p.card, p.connection, p.state])).toEqual([
      ["A-1", "one", "in_review"],
    ]);
  });

  test("review infers the stored session project and reads its connection", async () => {
    const t = await setup();
    writeFileSync(
      join(t.repo.home, ".devd", "config.json"),
      JSON.stringify({
        connections: {
          one: config.connections.one,
          two: { ...config.connections.one, team: "B" },
        },
        projects: {
          p1: { ...config.projects.p1, repo: t.repo.dir },
          p2: { repo: "/r/example-handle2/two", connection: "two" },
        },
      }),
    );
    withStore(t.dbPath, (s) => {
      s.insertSession({
        session_id: "session-1",
        name: "engineer:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p2",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: t.repo.dir,
        status: "running",
        started_at: 1,
      });
      s.saveCardText({
        card_id: LinearId.parse("A-1"),
        connection: "two",
        title: "Correct project",
        description: "Use the second connection.",
        saved_at: 1,
      });
    });
    await t.verify();
    const result = await t.cli(["review", "--card", "A-1"]);
    expect(result.code).toBe(0);
    expect(t.reviewer.prompts[0]).toContain("Correct project");
    expect(t.reviewer.prompts[0]).toContain("Use the second connection.");
    expect(t.built()).toBe(0);
    expect(t.pending().at(-1)).toMatchObject({ card: "A-1", connection: "two" });
  });

  test("an explicit review project overrides a different stored session project", async () => {
    const t = await setup();
    writeFileSync(
      join(t.repo.home, ".devd", "config.json"),
      JSON.stringify({
        connections: { one: config.connections.one, two: { ...config.connections.one, team: "B" } },
        projects: {
          p1: { ...config.projects.p1, repo: t.repo.dir },
          p2: { repo: "/r/o/two", connection: "two" },
        },
      }),
    );
    withStore(t.dbPath, (s) =>
      s.insertSession({
        session_id: "session-1",
        name: "engineer:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p2",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: t.repo.dir,
        status: "running",
        started_at: 1,
      }),
    );
    await t.verify();
    const result = await t.cli(["review", "--card", "A-1", "--project", "p1"]);
    expect(result.code).toBe(0);
    expect(t.reviewer.prompts[0]).toContain("Greet the user");
    expect(t.pending().at(-1)).toMatchObject({ card: "A-1", connection: "one" });
    expect(t.built()).toBe(0);
  });

  test("ship reaches merged, calls no tracker and stores an in-review move", async () => {
    const t = await setup({ ship_mode: "direct" });
    await t.pass();
    const res = await t.cli(["ship", "A-1", "--project", "p1"]);
    expect(res).toMatchObject({ code: 0, out: "merged" });
    expect(t.built()).toBe(0);
    expect(t.pending().at(-1)).toMatchObject({
      card: "A-1",
      connection: "one",
      state: "in_review",
    });
  });

  test("ship uses the session project without a project flag", async () => {
    const t = await setup({ ship_mode: "direct" });
    writeFileSync(
      join(t.repo.home, ".devd", "config.json"),
      JSON.stringify({
        connections: { one: config.connections.one, two: { ...config.connections.one, team: "B" } },
        projects: {
          p1: { ...config.projects.p1, repo: t.repo.dir },
          p2: { repo: "/r/o/two", connection: "two" },
        },
      }),
    );
    withStore(t.dbPath, (s) =>
      s.insertSession({
        session_id: "session-1",
        name: "engineer:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p1",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: t.repo.dir,
        status: "running",
        started_at: 1,
      }),
    );
    await t.pass();
    const result = await t.cli(["ship", "A-1"]);
    expect(result).toMatchObject({ code: 0, out: "merged" });
    expect(t.built()).toBe(0);
    expect(t.pending().at(-1)).toMatchObject({
      card: "A-1",
      connection: "one",
      state: "in_review",
    });
  });

  test("a card with no saved text is refused by review and ship", async () => {
    const t = await setup({}, false);
    await t.pass();
    const review = await t.cli(["review", "--card", "A-1", "--project", "p1"]);
    expect(review.code).toBe(1);
    expect(review.err).toContain("no card text saved for A-1; ask the TL");
    const ship = await t.cli(["ship", "A-1", "--project", "p1"]);
    expect(ship.code).toBe(1);
    expect(ship.out).toContain("no card text saved for A-1; ask the TL");
    expect(t.pending()).toEqual([]);
  });

  test("without a key and outside a session, the missing key is still refused", async () => {
    const t = await setup();
    const res = await t.cli(["review", "--card", "A-1", "--project", "p1"], {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "",
    });
    expect(res.code).toBe(2);
    expect(res.err).toContain("DEVD_TEST_KEY_ONE");
  });

  test("the private-reference scan skips the saved card text", async () => {
    for (const description of ["Follow-up of A-7.", "Written with Claude Code."]) {
      // A fresh repository each time: after one merge, a second call would not scan.
      const t = await setup({ ship_mode: "direct" });
      t.save(description);
      await t.pass();
      const res = await t.cli(["ship", "A-1", "--project", "p1"]);
      expect(res).toMatchObject({ code: 0, out: "merged" });
    }
  });

  test("review of a branch with no commit beyond the base refuses and uses no round", async () => {
    const t = await setup();
    await t.repo.git(["reset", "-q", "--hard", "origin/main"]);
    const res = await t.cli(["review", "--card", "A-1", "--project", "p1"]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("no commit beyond the merge base");
    expect(t.reviewer.prompts).toEqual([]);
    expect(withStore(t.dbPath, (s) => s.reviewBudget("A-1").rounds_used)).toBe(0);
  });
});

describe("devd ship --follow", () => {
  test("repeats pr-open and ci-pending steps, waiting 15 s between ci-pending steps", async () => {
    const t = await setup({ ship_checks: ["build"] });
    await t.pass();
    t.host.afterOp = async (op) => {
      if (op === "checksAt" && t.host.count("checksAt") === 3)
        await t.host.setCheck("build", "success");
      return null;
    };
    const start = t.clock.now();
    const res = await t.cli(["ship", "A-1", "--project", "p1", "--follow"]);
    expect(res).toMatchObject({ code: 0, out: "merged" });
    expect(t.host.count("openPr")).toBe(1);
    expect(t.host.count("merge")).toBe(1);
    expect(t.clock.now() - start).toBe(30_000);
  });
});

describe("a worker's card moves in one ship process", () => {
  /** A worker's ship call: no tracker key, and a recorded way to HQ for the moves. */
  async function worker(failSends = 0) {
    const t = await setup({ ship_checks: ["build"] });
    await t.pass();
    const access = openCardAccess(
      Config.parse(config),
      "p1",
      { DEVD_SESSION_ID: "session-1" },
      () => {
        throw new Error("a keyless call must not build a tracker");
      },
    );
    if (!access.ok) throw new Error(access.error.kind);
    const opened = Store.open(t.dbPath, t.clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const logger = new MemoryLogger(t.clock);
    const sent: string[] = [];
    let failing = failSends;
    const hqStages: HqStages = {
      warn: () => {},
      send: async (data) => {
        sent.push(data.to);
        if (failing === 0) return null;
        failing -= 1;
        return "HQ is down";
      },
    };
    /** The deps of one `devd ship` process: each process has its own holder. */
    const processDeps = (): ShipDeps => ({
      store,
      clock: t.clock,
      logger,
      git: gitRunner({ clock: t.clock, logger, env: t.repo.env() }),
      host: () => t.host,
      tracker: access.value,
      lockDir: join(t.repo.home, "locks"),
      deadlineMs: SHIP_DEADLINE_MS,
      startDeadline: (ms: number) => clockDeadline(t.clock, ms),
      hqStages,
    });
    const req = { card: LinearId.parse("A-1"), cwd: t.repo.dir, repo: "example-handle2/one" };
    const step = (deps: ShipDeps) => async () => shipCard(req, deps);
    const events = (kind: string) => store.eventsOfKind(kind).map((e) => e.data.state);
    /** The build check passes at the `n`th read of the checks. */
    const passAt = (n: number) => {
      t.host.afterOp = async (op) => {
        if (op === "checksAt" && t.host.count("checksAt") === n)
          await t.host.setCheck("build", "success");
        return null;
      };
    };
    return { ...t, sent, processDeps, step, events, passAt };
  }

  test("a follow run with three ci-pending steps sends in_review once", async () => {
    const t = await worker();
    t.passAt(4);
    const start = t.clock.now();
    const outcome = await followShip(t.step(t.processDeps()), t.clock);
    expect(outcome.kind).toBe("merged");
    // Three ci-pending steps: three waits of 15 s.
    expect(t.clock.now() - start).toBe(45_000);
    expect(t.sent).toEqual(["in_review"]);
    expect(t.events("card.moved")).toEqual(["in_review"]);
  });

  test("in_review, in_progress after a rebase, then in_review are all sent", async () => {
    const t = await worker();
    const step = t.step(t.processDeps());
    const kinds: string[] = [];
    for (let i = 0; i < 2; i++) kinds.push((await step()).kind);
    await t.repo.moveMain();
    kinds.push((await step()).kind);
    await t.pass();
    for (let i = 0; i < 2; i++) kinds.push((await step()).kind);
    expect(kinds).toEqual(["pr-open", "ci-pending", "rebased", "ci-pending", "ci-pending"]);
    expect(t.sent).toEqual(["in_review", "in_progress", "in_review"]);
  });

  test("a failed send is sent again by the next step and stored once", async () => {
    const t = await worker(1);
    const step = t.step(t.processDeps());
    const kinds: string[] = [];
    for (let i = 0; i < 3; i++) kinds.push((await step()).kind);
    expect(kinds).toEqual(["pr-open", "ci-pending", "ci-pending"]);
    // The failed attempt and the one that worked; the third step has nothing left to send.
    expect(t.sent).toEqual(["in_review", "in_review"]);
    expect(t.events("card.moved")).toEqual(["in_review"]);
  });

  test("a second ship process does not send in_review again", async () => {
    const t = await worker();
    expect((await t.step(t.processDeps())()).kind).toBe("pr-open");
    expect((await t.step(t.processDeps())()).kind).toBe("ci-pending");
    expect(t.sent).toEqual(["in_review"]);
  });
});
