/** `devd repo add --project` through the real CLI entry with an empty HOME. */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

function git(cwd: string, ...args: string[]) {
  // hygiene-allow real-deadline: the cap of a local git call; one call, 10 s.
  return exec({ cmd: "git", args, cwd, purpose: "test git", timeoutMs: 10_000 });
}

test("a fresh HOME gets projects.demo and tick.auto_spawn true", async () => {
  const repo = tempDir();
  const home = tempDir();
  writeFileSync(join(repo, "package.json"), "{}");
  mkdirSync(join(repo, "test"));
  writeFileSync(
    join(repo, "test", "a.test.ts"),
    'import {test,expect} from "bun:test"; test("a",()=>expect(1).toBe(1));',
  );
  await git(repo, "init", "-q", "-b", "main");
  // A local file dependency gives a lockfile that a frozen install accepts with no network.
  mkdirSync(join(repo, "dep"));
  writeFileSync(join(repo, "dep", "package.json"), '{"name":"dep","version":"1.0.0"}');
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify({ scripts: { lint: "true" }, dependencies: { dep: "file:./dep" } }),
  );
  await exec({
    cmd: "bun",
    args: ["install"],
    cwd: repo,
    purpose: "test lock",
    // hygiene-allow real-deadline: the cap of a local install; one call, 10 s.
    timeoutMs: 10_000,
  });
  const file = join(home, ".devd", "config.json");
  expect(existsSync(file)).toBe(false);
  const r = await exec({
    cmd: "bun",
    args: [
      join(import.meta.dir, "../../../src/cli/main.ts"),
      "repo",
      "add",
      repo,
      "--default-branch",
      "main",
      "--project",
      "demo",
    ],
    cwd: repo,
    env: childEnv(home),
    purpose: "test repo add",
    // hygiene-allow real-deadline: the cap of one real CLI run; one call, 30 s.
    timeoutMs: 30_000,
  });
  expect(r.exitCode).toBe(0);
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  expect(cfg.projects.demo.repo).toBe(repo);
  expect(cfg.tick.auto_spawn).toBe(true);
}, 55_000);
