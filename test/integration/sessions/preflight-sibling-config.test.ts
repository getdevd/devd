import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryLogger } from "../../../src/core/log.ts";
import { projectFailures } from "../../../src/sessions/preflight.ts";
import { engineerRepo } from "../../helpers/engineer-repo.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { tempDir } from "../../helpers/tmp.ts";

const gitDeps = (t: Awaited<ReturnType<typeof engineerRepo>>) => ({
  clock: t.clock,
  logger: new MemoryLogger(t.clock),
  env: t.env,
});

const cfg = (dir: string) => join(dir, ".devd", "config.json");

function writeBroken(dir: string): void {
  mkdirSync(join(dir, ".devd"), { recursive: true });
  writeFileSync(cfg(dir), "{ not json");
}

describe("a clone with no repo config", () => {
  test("the spawn refusal names the sibling config to copy", async () => {
    const t = await engineerRepo();
    const second = await GitRepo.create({ "a.txt": "a\n" }, tempDir());
    writeFileSync(
      join(t.repo.home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        connections: {
          one: {
            kind: "linear",
            workspace: "personal",
            team: "A",
            api_key_env: "DEVD_TEST_KEY_ONE",
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        projects: {
          p1: {
            repo: t.repo.dir,
            connection: "one",
            repos: { first: { path: t.repo.dir }, second: { path: second.dir } },
          },
        },
      }),
    );
    const res = await t.cli(["spawn", "engineer", "--card", "A-1", "--repo", "second"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain(`the repo config ${cfg(second.dir)} does not exist`);
    expect(res.err).toContain(`fix: copy ${cfg(t.repo.dir)} to ${cfg(second.dir)}`);
    expect(existsSync(cfg(second.dir))).toBe(false);
  }, 60_000);

  test("the first loadable sibling in list order is the one to copy", async () => {
    const t = await engineerRepo();
    const broken = await GitRepo.create({ "a.txt": "a\n" }, tempDir());
    const target = await GitRepo.create({ "a.txt": "a\n" }, tempDir());
    writeBroken(broken.dir);
    const failures = await projectFailures(target.dir, gitDeps(t), [broken.dir, t.repo.dir]);
    expect(failures[0]?.fix).toBe(`copy ${cfg(t.repo.dir)} to ${cfg(target.dir)}`);
    expect(existsSync(cfg(target.dir))).toBe(false);
  }, 60_000);

  test("an invalid sibling config or no sibling keeps the create text", async () => {
    const t = await engineerRepo();
    const broken = await GitRepo.create({ "a.txt": "a\n" }, tempDir());
    const target = await GitRepo.create({ "a.txt": "a\n" }, tempDir());
    writeBroken(broken.dir);
    const create = `create ${cfg(target.dir)} with lint, test and test_report (kept out of git)`;
    const withBroken = await projectFailures(target.dir, gitDeps(t), [broken.dir]);
    expect(withBroken[0]?.fix).toBe(create);
    const alone = await projectFailures(target.dir, gitDeps(t));
    expect(alone[0]?.fix).toBe(create);
  }, 60_000);
});
