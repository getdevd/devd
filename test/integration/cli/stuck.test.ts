import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { LOCAL_SUPERVISION } from "../../../src/sessions/local-supervisor.ts";
import { engineerRepo, ID1 } from "../../helpers/engineer-repo.ts";
import { pollUntil } from "../../helpers/race.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// The cases that need no git are in test/unit/cli/stuck.test.ts.
const own = () => lastingTempDir("devd-stuck-", () => {});
const INSIDE = {
  DEVD_SESSION_SECRET: "test-secret",
  DEVD_SESSION_ID: ID1,
  DEVD_ROLE: "engineer",
  DEVD_CARD: "A-1",
};
const Q = "which greeting?";

type Repo = Awaited<ReturnType<typeof engineerRepo>>;

async function fresh() {
  const t = await engineerRepo({}, own());
  await t.spawn("A-1");
  return t;
}

const blockedEvents = (t: Repo) =>
  t.db((s) => s.cardEvents("A-1")).filter((e) => e.kind === "card.blocked");
const asks = (t: Repo) => t.db((s) => s.messagesOf(["tl:p1"])).filter((m) => m.type === "ask");

/** Plays the detached stop; fails if it has not finished in 5 s. */
async function drainWithin5s(t: Repo) {
  let finished = false;
  const playing = t.runner.drain().then(() => {
    finished = true;
  });
  expect(await pollUntil(() => finished, 5_000)).toBe(true);
  await playing;
}

describe("devd stuck on a real worktree", () => {
  test("inside the session: one block, one ask stored before the detach, worktree and branch kept", async () => {
    const t = await fresh();
    const atDetach: string[][] = [];
    const detach = t.runner.detach.bind(t.runner);
    t.runner.detach = async (argv) => {
      atDetach.push(asks(t).map((m) => `${m.from_addr}|${m.to_addr}|${m.text}`));
      return detach(argv);
    };
    const res = await t.cli(
      ["stuck", Q, "--cause", "c", "--tried", "t"],
      t.worktree("A-1"),
      INSIDE,
    );
    // The fake runner queues the detached stop; nothing runs it during the wait.
    expect(res.code).toBe(1);
    expect(res.err).toContain("the stop is not confirmed after 20 s");
    expect(res.out).toBe("");
    expect(atDetach).toEqual([[`${ID1}|tl:p1|${Q} / Cause: c / Tried: t\nCard: A-1; project: p1`]]);
    expect(blockedEvents(t).map((e) => e.data)).toEqual([
      { card: "A-1", session: ID1, reason: `${Q} / Cause: c / Tried: t` },
    ]);
    expect(existsSync(t.worktree("A-1"))).toBe(true);
    expect(await t.hasBranch("devd/A-1")).toBe(true);
    await drainWithin5s(t);
    expect(t.db((s) => s.getSession(ID1))).toMatchObject({
      status: "gone",
      exit_reason: "blocked",
    });
    expect(existsSync(t.worktree("A-1"))).toBe(true);
    expect(await t.hasBranch("devd/A-1")).toBe(true);
  });

  test("a supervised blocker stays with the local operator after its Engineer stops", async () => {
    const t = await fresh();
    t.db((store) =>
      store.appendEvent(LOCAL_SUPERVISION, {
        session: ID1,
        card: "A-1",
        project: "p1",
      }),
    );
    const blocked = await t.cli(
      ["stuck", Q, "--cause", "c", "--tried", "t"],
      t.worktree("A-1"),
      INSIDE,
    );
    expect(blocked.err).toContain("the stop is not confirmed after 20 s");
    await drainWithin5s(t);

    const pending = t.db((store) => store.pendingMessages(["owner"]));
    expect(pending.map(({ from_addr, text }) => ({ from_addr, text }))).toEqual([
      { from_addr: ID1, text: `${Q} / Cause: c / Tried: t\nCard: A-1; project: p1` },
    ]);
    expect(asks(t)).toEqual([]);
    const run = await t.cli(["run", "A-1", "--project", "p1"]);
    expect(run.code).toBe(0);
    expect(run.out).toContain(`Question ${pending[0]?.id}: ${Q}`);
    const answered = await t.cli([
      "run",
      "A-1",
      "--project",
      "p1",
      "--answer",
      String(pending[0]?.id),
      "Use hello",
    ]);
    expect(answered.code).toBe(0);
    expect(t.db((store) => store.getSession(ID1)?.status)).toBe("running");
    expect(t.runner.resumes).toHaveLength(1);

    await t.cli(["stuck", "A newer blocker", "--cause", "c", "--tried", "t"], t.worktree("A-1"), {
      ...INSIDE,
      DEVD_SESSION_SECRET: t.runner.resumes[0]?.spec.secret ?? "",
    });
    await drainWithin5s(t);
    expect(t.db((store) => store.getSession(ID1)?.status)).toBe("gone");
    expect(
      t.db((store) => store.pendingMessages(["owner"])).map((message) => message.text),
    ).toEqual(["A newer blocker / Cause: c / Tried: t\nCard: A-1; project: p1"]);
    const repeated = await t.cli([
      "run",
      "A-1",
      "--project",
      "p1",
      "--answer",
      String(pending[0]?.id),
      "Use hello",
    ]);
    expect(repeated.out).toContain("already answered");
    expect(t.db((store) => store.getSession(ID1)?.status)).toBe("gone");
    expect(t.runner.resumes).toHaveLength(1);
  });

  test("outside a session: blocks, stores no message, keeps the worktree", async () => {
    const t = await fresh();
    const res = await t.cli(["stuck", Q, "--cause", "c", "--tried", "t", "--card", "A-1"]);
    expect(res).toEqual({
      code: 0,
      out: `blocked A-1: stopped hq/eng:A-1, kept ${t.worktree("A-1")}\n`,
      err: "",
    });
    expect(asks(t)).toEqual([]);
    expect(t.db((s) => s.getSession(ID1))).toMatchObject({
      status: "gone",
      exit_reason: "blocked",
    });
    expect(existsSync(t.worktree("A-1"))).toBe(true);
    expect(await t.hasBranch("devd/A-1")).toBe(true);
  });

  test("a failed stop leaves worktree and branch in place, and the retry too", async () => {
    const t = await fresh();
    t.runner.failingStops = 1;
    const failed = await t.cli(["stuck", Q, "--cause", "c", "--tried", "t", "--card", "A-1"]);
    expect(failed.code).toBe(1);
    expect(blockedEvents(t)).toHaveLength(1);
    expect(asks(t)).toEqual([]);
    expect(t.db((s) => s.getSession(ID1))?.status).toBe("running");
    expect(existsSync(t.worktree("A-1"))).toBe(true);
    expect(await t.hasBranch("devd/A-1")).toBe(true);
    expect((await t.cli(["stuck", Q, "--cause", "c", "--tried", "t", "--card", "A-1"])).code).toBe(
      0,
    );
    expect(existsSync(t.worktree("A-1"))).toBe(true);
    expect(await t.hasBranch("devd/A-1")).toBe(true);
  });

  const full = () => {
    throw new Error("db full");
  };
  const down = async () => {
    throw new Error("delivery down");
  };
  type Hooks = Parameters<typeof import("../../../src/cli/done.ts")["stuckCommandWith"]>[0];
  const failing: [string, "stuck" | "done", Hooks, number][] = [
    ["storing", "stuck", { addMessage: full }, 0],
    ["delivering", "stuck", { deliverTo: down }, 1],
    ["storing", "done", { addMessage: full }, 0],
    ["delivering", "done", { deliverTo: down }, 1],
    ["an unknown project", "stuck", {}, 0],
    ["an unknown project", "done", {}, 0],
  ];
  test.each(failing)(
    "%s through %s warns once and keeps worktree and branch",
    async (what, cmd, hooks, count) => {
      const t = await fresh();
      if (what === "an unknown project") {
        const db = new Database(t.dbPath);
        db.run(`UPDATE sessions SET project = 'ghost' WHERE session_id = '${ID1}'`);
        db.close();
      }
      const { stuckCommandWith, doneCommandWith } = await import("../../../src/cli/done.ts");
      expect(stuckCommandWith).toBeDefined();
      expect(doneCommandWith).toBeDefined();
      const d = t.depsOf(t.worktree("A-1"), INSIDE);
      const argv =
        cmd === "stuck" ? [Q, "--cause", "c", "--tried", "t"] : ["--card", "A-1", "--blocked", Q];
      const run = cmd === "stuck" ? stuckCommandWith(hooks) : doneCommandWith(hooks);
      expect(await run(argv, d.deps)).toBe(1);
      expect(d.err()).toContain("the stop is not confirmed after 20 s");
      const warnings = d
        .err()
        .split("\n")
        .filter((l) => l.includes("warning:"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toStartWith(`devd ${cmd}: warning:`);
      expect(asks(t)).toHaveLength(count);
      expect(blockedEvents(t)).toHaveLength(1);
      expect(t.runner.detached).toHaveLength(1);
      expect(existsSync(t.worktree("A-1"))).toBe(true);
      expect(await t.hasBranch("devd/A-1")).toBe(true);
      await drainWithin5s(t);
      expect(t.db((s) => s.getSession(ID1))?.exit_reason).toBe("blocked");
      expect(existsSync(t.worktree("A-1"))).toBe(true);
      expect(await t.hasBranch("devd/A-1")).toBe(true);
    },
  );
});
