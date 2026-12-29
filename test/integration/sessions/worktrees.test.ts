import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { engineerRepo, ID1, ID2 } from "../../helpers/engineer-repo.ts";

// Each git child has a 60 s deadline (killed and reaped when it passes); the test budget
// is above it plus cleanup. A test takes about a second on an idle machine.
setDefaultTimeout(90_000);

const GREET = "export const greet = (name: string) => 'hello, ' + name;\n";
const HOUR_MS = 60 * 60 * 1000;

const Row = z.object({
  card: z.string(),
  machine: z.string(),
  state: z.string(),
  age_ms: z.number(),
  uncommitted: z.number().nullable(),
  unmerged_commits: z.number().nullable(),
  path: z.string(),
  branch: z.string(),
  created_at: z.number(),
});
const List = z.object({ worktrees: z.array(Row) });

type Harness = Awaited<ReturnType<typeof engineerRepo>>;

async function listJson(t: Harness) {
  const res = await t.cli(["worktree", "list", "--json"]);
  expect(res).toMatchObject({ code: 0, err: "" });
  return List.parse(JSON.parse(res.out)).worktrees;
}

/** `devd worktree list` human output as rows of cells. */
async function listHuman(t: Harness): Promise<string[][]> {
  const res = await t.cli(["worktree", "list"]);
  expect(res).toMatchObject({ code: 0, err: "" });
  const [header, ...lines] = res.out.trim().split("\n");
  expect(header?.split(/\s{2,}/)).toEqual([
    "CARD",
    "MACHINE",
    "STATE",
    "AGE",
    "UNCOMMITTED",
    "UNMERGED",
    "PATH",
  ]);
  return lines.map((l) => l.split(/\s{2,}/));
}

const ref = (sessionId: string) => ({
  sessionId,
  name: "eng:A-1",
  runtime: "fake",
  handle: sessionId,
});

describe("devd worktree list", () => {
  test("a running Engineer's worktree is live, with its age, uncommitted changes and unmerged commits; --json has the same fields; a deleted directory is missing", async () => {
    const t = await engineerRepo();
    const spawnedAt = t.clock.now();
    await t.spawn("A-1");
    await t.commit("A-1", "src/greet.ts", GREET, "Add the greeting");
    await t.commit("A-1", "src/name.ts", "export const name = 'x';\n", "Add a name");
    writeFileSync(join(t.worktree("A-1"), "src/greet.ts"), `${GREET}// more\n`);
    writeFileSync(join(t.worktree("A-1"), "scratch.txt"), "new\n");
    t.clock.advance(2 * HOUR_MS + 5 * 60_000);

    expect(await listJson(t)).toEqual([
      {
        card: "A-1",
        machine: "hq",
        state: "live",
        age_ms: 2 * HOUR_MS + 5 * 60_000,
        uncommitted: 2,
        unmerged_commits: 2,
        path: t.worktree("A-1"),
        branch: "devd/A-1",
        created_at: spawnedAt,
      },
    ]);
    expect(await listHuman(t)).toEqual([
      ["A-1", "hq", "live", "2h 5m", "2", "2", t.worktree("A-1")],
    ]);

    rmSync(t.worktree("A-1"), { recursive: true, force: true });
    expect(await listJson(t)).toMatchObject([{ card: "A-1", state: "missing", uncommitted: null }]);
    expect((await listHuman(t))[0]?.[2]).toBe("missing");
  });

  test("a killed Engineer that was not resumed leaves its worktree listed as ended, with the change intact, also after a reopen", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    writeFileSync(join(t.worktree("A-1"), "README.md"), "app, changed\n");
    t.runner.kill(ID1);
    expect(await t.runner.status(ref(ID1))).toEqual({ ok: true, value: "stopped" });

    const before = await listJson(t);
    expect(before).toMatchObject([{ card: "A-1", state: "ended", uncommitted: 1 }]);
    expect(readFileSync(join(t.worktree("A-1"), "README.md"), "utf8")).toBe("app, changed\n");

    // Each devd call opens and closes the store; open and close it once more besides.
    t.db((s) => s.listWorktrees());
    expect(await listJson(t)).toEqual(before);
  });

  test("blocked, then resumed, then killed with no new card event: the worktree is ended, not blocked", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    const blocked = await t.cli([
      "stuck",
      "need the API spec",
      "--cause",
      "c",
      "--tried",
      "t",
      "--card",
      "A-1",
    ]);
    expect(blocked.code).toBe(0);
    expect(await listJson(t)).toMatchObject([{ state: "blocked" }]);

    t.clock.advance(60_000);
    const resumed = await t.cli(["resume", "eng:A-1", "--message", "the spec is in the card"]);
    expect(resumed.code).toBe(0);
    expect(await listJson(t)).toMatchObject([{ state: "live" }]);

    t.clock.advance(60_000);
    t.runner.kill(ID1);
    expect(await listJson(t)).toMatchObject([{ state: "ended" }]);
  });

  test("blocked, resumed and killed within one clock tick: the worktree is ended, not blocked", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    expect(
      (await t.cli(["stuck", "need the API spec", "--cause", "c", "--tried", "t", "--card", "A-1"]))
        .code,
    ).toBe(0);
    expect((await t.cli(["resume", "eng:A-1"])).code).toBe(0);
    t.runner.kill(ID1);
    expect(await listJson(t)).toMatchObject([{ state: "ended" }]);
  });

  test("a card.blocked appended after the attempt ended does not make the worktree blocked", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    t.runner.kill(ID1);
    t.db((s) => s.recordSessionExit(ID1, null));
    expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "gone", exit_reason: null });

    const blocked = await t.cli([
      "stuck",
      "need the API spec",
      "--cause",
      "c",
      "--tried",
      "t",
      "--card",
      "A-1",
    ]);
    expect(blocked.code).toBe(0);
    expect(t.db((s) => s.cardEvents("A-1")).map((e) => e.kind)).toContain("card.blocked");
    expect(await listJson(t)).toMatchObject([{ state: "ended" }]);
  });
});

describe("devd worktree remove", () => {
  test("refuses while the card's Engineer runs, naming devd stop", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    const res = await t.cli(["worktree", "remove", "A-1", "--yes"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("devd stop eng:A-1");
    expect(existsSync(t.worktree("A-1"))).toBe(true);
    expect(await t.hasBranch("devd/A-1")).toBe(true);
    expect(t.db((s) => s.listWorktrees())).toHaveLength(1);
  });

  test("removes a killed Engineer's worktree: the runner says it stopped", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    t.runner.kill(ID1);
    expect(t.db((s) => s.getSession(ID1))?.status).toBe("running");

    const res = await t.cli(["worktree", "remove", "A-1", "--yes"]);
    expect(res).toMatchObject({ code: 0, err: "" });
    expect(existsSync(t.worktree("A-1"))).toBe(false);
    expect(await t.hasBranch("devd/A-1")).toBe(false);
    expect(t.db((s) => s.listWorktrees())).toEqual([]);
  });

  test("refuses when the runner cannot read the session's status", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    t.runner.statusFails.add(ID1);
    const res = await t.cli(["worktree", "remove", "A-1", "--yes"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("status");
    expect(existsSync(t.worktree("A-1"))).toBe(true);
    expect(await t.hasBranch("devd/A-1")).toBe(true);
    expect(t.db((s) => s.listWorktrees())).toHaveLength(1);
  });

  test("without --yes refuses for only uncommitted changes and for only unmerged commits, naming what would be lost; with --yes removes from the main checkout", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    await t.spawn("A-2");
    // A-1: only an uncommitted change. A-2: only a commit not on main.
    writeFileSync(join(t.worktree("A-1"), "README.md"), "app, changed\n");
    await t.commit("A-2", "src/wave.ts", "export const wave = 1;\n", "Add the wave");
    expect((await t.cli(["stop", "eng:A-1"])).code).toBe(0);
    expect((await t.cli(["stop", "eng:A-2"])).code).toBe(0);
    expect(t.runner.stops).toEqual([ID1, ID2]);

    const dirty = await t.cli(["worktree", "remove", "A-1"]);
    expect(dirty.code).toBe(1);
    expect(dirty.err).toContain("1 uncommitted change(s)");
    expect(dirty.err).toContain("README.md");
    expect(dirty.err).not.toContain("commit(s)");
    expect(dirty.err).toContain("--yes");
    expect(readFileSync(join(t.worktree("A-1"), "README.md"), "utf8")).toBe("app, changed\n");

    const ahead = await t.cli(["worktree", "remove", "A-2"]);
    expect(ahead.code).toBe(1);
    expect(ahead.err).toContain("1 commit(s) not on the default branch");
    expect(ahead.err).toContain("Add the wave");
    expect(ahead.err).not.toContain("uncommitted");
    expect(existsSync(t.worktree("A-2"))).toBe(true);
    expect(await t.hasBranch("devd/A-2")).toBe(true);
    expect(t.db((s) => s.listWorktrees())).toHaveLength(2);

    t.gitCalls.length = 0;
    for (const card of ["A-1", "A-2"]) {
      const res = await t.cli(["worktree", "remove", card, "--yes"], t.worktree(card));
      expect(res).toMatchObject({ code: 0, err: "" });
      expect(existsSync(t.worktree(card))).toBe(false);
      expect(await t.hasBranch(`devd/${card}`)).toBe(false);
    }
    expect(t.db((s) => s.listWorktrees())).toEqual([]);
    expect(t.gitCalls.some((c) => c.args.includes("remove"))).toBe(true);
    expect(new Set(t.gitCalls.map((c) => c.cwd))).toEqual(new Set([t.repo.dir]));
  });

  test("an unknown card or bad usage is refused", async () => {
    const t = await engineerRepo();
    expect((await t.cli(["worktree", "remove", "A-9"])).code).toBe(1);
    expect((await t.cli(["worktree", "remove"])).code).toBe(2);
    expect((await t.cli(["worktree", "nope"])).code).toBe(2);
    expect((await t.cli(["worktree", "list", "--bad"])).code).toBe(2);
  });
});

describe("devd spawn engineer", () => {
  test("writes the worktrees row once; a second spawn for the card keeps it", async () => {
    const t = await engineerRepo();
    const at = t.clock.now();
    await t.spawn("A-1");
    const row = {
      card_id: "A-1",
      machine: "hq",
      path: t.worktree("A-1"),
      branch: "devd/A-1",
      created_at: at,
    };
    expect(t.db((s) => s.listWorktrees())).toEqual([row]);

    expect((await t.cli(["stop", "eng:A-1"])).code).toBe(0);
    t.clock.advance(60_000);
    await t.spawn("A-1");
    expect(t.db((s) => s.listWorktrees())).toEqual([row]);
  });
});
