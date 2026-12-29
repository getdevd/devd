/** `devd repo add` against real processes: the default gate and the remote default branch. */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RepoAddIo } from "../../../src/cli/deps.ts";
import { repoCommand } from "../../../src/cli/repo-add.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { exec } from "../../helpers/cli.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

function git(cwd: string, ...args: string[]) {
  // hygiene-allow real-deadline: the cap of a real git call; at most five calls, 50 s in all.
  return exec({ cmd: "git", args, cwd, purpose: "test git", timeoutMs: 10_000 });
}

async function bunFixture(): Promise<string> {
  const root = tempDir();
  // A local file dependency gives a lockfile that a frozen install accepts with no network.
  mkdirSync(join(root, "dep"));
  writeFileSync(join(root, "dep", "package.json"), '{"name":"dep","version":"1.0.0"}');
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ scripts: { lint: "true" }, dependencies: { dep: "file:./dep" } }),
  );
  mkdirSync(join(root, "test"));
  writeFileSync(
    join(root, "test", "a.test.ts"),
    'import {test,expect} from "bun:test"; test("a",()=>expect(1).toBe(1));',
  );
  await exec({
    cmd: "bun",
    args: ["install"],
    cwd: root,
    purpose: "test lock",
    // hygiene-allow real-deadline: the cap of a local install; one call, 10 s.
    timeoutMs: 10_000,
  });
  return root;
}

function depsAt(root: string, repoAdd: RepoAddIo) {
  return {
    ...depsFor(
      { home: root, clock: new FakeClock() },
      () => {},
      () => {},
    ),
    cwd: root,
    repoAdd,
  };
}

test("with no injected gate, repo add runs setup, lint and bun test and gets a report", async () => {
  const root = await bunFixture();
  // No terminal: the policy comes from the default, whatever stdin the runner has.
  // hygiene-allow real-deadline: 10 s caps each of the three gate commands, 30 s in all.
  const deps = depsAt(root, { timeoutMs: 10_000, isTTY: () => false });
  expect(await repoCommand(["add", root, "--default-branch", "main"], deps)).toBe(0);
  expect(existsSync(join(root, ".devd", "test-report.json"))).toBe(true);
}, 40_000);

test("the remote HEAD gives develop and no main ref is created", async () => {
  const remote = tempDir();
  await git(remote, "init", "-q", "-b", "develop");
  await git(
    remote,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "x",
  );
  const root = tempDir();
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
  writeFileSync(join(root, "bun.lock"), "");
  await git(root, "init", "-q", "-b", "develop");
  await git(root, "remote", "add", "origin", remote);
  const deps = depsAt(root, {
    isTTY: () => true,
    confirm: async () => true,
    ask: async () => "library",
    gate: async (_r, cfg) => {
      mkdirSync(join(root, ".devd"), { recursive: true });
      writeFileSync(join(root, cfg.test_report ?? ""), "<testsuites/>");
      return { ok: true, detail: "" };
    },
  });
  expect(await repoCommand(["add", root], deps)).toBe(0);
  expect(JSON.parse(readFileSync(join(root, ".devd", "config.json"), "utf8")).default_branch).toBe(
    "develop",
  );
  for (const dir of [root, remote]) {
    const refs = await git(dir, "for-each-ref", "refs/heads/main", "refs/remotes/origin/main");
    expect(refs.stdout).toBe("");
  }
  const heads = await git(remote, "for-each-ref", "--format=%(refname)", "refs/heads");
  expect(heads.stdout.trim()).toBe("refs/heads/develop");
}, 60_000);
