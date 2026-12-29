import { describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_OK } from "../../../src/cli/deps.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import { sessionEnv } from "../../../src/sessions/runner.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { writeRepoConfig } from "../../helpers/preflight.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { A, setup } from "../../helpers/worker-setup.ts";

/** A worker whose project has the repos `a` (the rig's repo) and `b`. */
async function two(ready = true) {
  const s = await setup();
  const b = await GitRepo.create({ "b.txt": "b\n" }, tempDir());
  if (ready) writeRepoConfig(b.dir);
  writeFileSync(
    join(s.home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      projects: {
        p1: { repo: s.repo.dir, repos: { a: { path: s.repo.dir }, b: { path: b.dir } } },
      },
    }),
  );
  const repos = [
    { key: "a", path: s.repo.dir },
    { key: "b", path: b.dir },
  ];
  const wt = (dir: string) => join(dir, ".devd", "worktrees", "A-1");
  const start = () => s.start({ repo_key: "a", repos });
  return { s, b: b.dir, wt, start };
}

describe("devd worker start: a card of several repositories", () => {
  test("makes one worktree per repo and names each one in the reply", async () => {
    const t = await two();
    const res = await t.start();
    expect(res.code).toBe(EXIT_OK);
    const reply = JSON.parse(res.out);
    expect(reply.result).toBe("started");
    expect(reply.worktrees).toEqual([
      { repo_key: "a", path: t.wt(t.s.repo.dir), branch: "devd/A-1" },
      { repo_key: "b", path: t.wt(t.b), branch: "devd/A-1" },
    ]);
    expect(existsSync(t.wt(t.s.repo.dir))).toBe(true);
    expect(existsSync(t.wt(t.b))).toBe(true);
    expect(t.s.inStore((store) => store.cardRepos("A-1"))).toEqual(["a", "b"]);
  });

  test("a second worktree that cannot be made removes the first and starts nothing", async () => {
    const t = await two(false);
    const res = await t.start();
    const reply = JSON.parse(res.out);
    expect(reply.result).toBe("failed");
    expect(existsSync(t.wt(t.s.repo.dir))).toBe(false);
    expect(existsSync(t.wt(t.b))).toBe(false);
    expect(t.s.inStore((store) => store.worktreesOf("A-1", "hq"))).toEqual([]);
    expect(t.s.inStore((store) => store.listSessions())).toEqual([]);
  });

  test("a worker resume makes a missing second worktree again and gives both edit roots", async () => {
    const t = await two();
    expect((await t.start()).code).toBe(EXIT_OK);
    t.s.inStore((store) => specPass(store, "A-1", "d", "t"));
    expect((await t.s.cli(["stop", A])).code).toBe(EXIT_OK);
    rmSync(t.wt(t.b), { recursive: true, force: true });
    const res = await t.s.cli(
      ["worker", "resume"],
      JSON.stringify({ session_id: A, message: "again" }),
    );
    expect(res.err).toBe("");
    expect(res.code).toBe(EXIT_OK);
    expect(existsSync(t.wt(t.b))).toBe(true);
    const spec = t.s.fake.resumes.at(-1)?.spec;
    if (spec === undefined) throw new Error("no session resumed");
    expect(spec.cwd).toBe(t.wt(t.s.repo.dir));
    expect(JSON.parse(sessionEnv(spec, A).DEVD_WORKTREES ?? "")).toEqual([
      t.wt(t.s.repo.dir),
      t.wt(t.b),
    ]);
  });

  test("a resume of a session whose unit ended with its row still running makes the worktree again", async () => {
    const t = await two();
    expect((await t.start()).code).toBe(EXIT_OK);
    t.s.inStore((store) => specPass(store, "A-1", "d", "t"));
    t.s.fake.kill(A);
    rmSync(t.wt(t.b), { recursive: true, force: true });
    const res = await t.s.cli(
      ["worker", "resume"],
      JSON.stringify({ session_id: A, message: "again" }),
    );
    expect(res.err).toBe("");
    expect(res.code).toBe(EXIT_OK);
    expect(existsSync(t.wt(t.b))).toBe(true);
    expect(t.s.fake.resumes).toHaveLength(1);
  });

  test("a request with no repos list still parses and its reply has no worktrees list", async () => {
    const s = await setup();
    expect(StartRequest.safeParse(s.request()).success).toBe(true);
    const res = await s.start();
    expect(res.code).toBe(EXIT_OK);
    expect(JSON.parse(res.out).worktrees).toBeUndefined();
  });
});
