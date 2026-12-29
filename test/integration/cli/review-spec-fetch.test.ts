import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { Config } from "../../../src/core/config.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { childEnv, realDeps, tool, withPath } from "../../helpers/env.ts";
import { gitIn } from "../../helpers/git-in.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Loaded here so a base without the change fails by assertion, not by a load error.
const names = await import("../../../src/cli/review-spec-names.ts").catch(() => null);

/** An origin and a clone that is 2 commits behind; the newest origin commit adds `src/new-file.ts`. */
async function behindClone() {
  const root = tempDir("devd-fetch-");
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const clone = join(root, "clone");
  mkdirSync(work);
  await gitIn(root, "init", "-q", "--bare", "-b", "main", origin);
  await gitIn(work, "init", "-q", "-b", "main");
  writeFileSync(join(work, "a.txt"), "a\n");
  await gitIn(work, "add", ".");
  await gitIn(work, "commit", "-qm", "one");
  await gitIn(work, "remote", "add", "origin", origin);
  await gitIn(work, "push", "-q", "origin", "main");
  await gitIn(root, "clone", "-q", origin, clone);
  writeFileSync(join(work, "b.txt"), "b\n");
  await gitIn(work, "add", ".");
  await gitIn(work, "commit", "-qm", "two");
  mkdirSync(join(work, "src"));
  writeFileSync(join(work, "src/new-file.ts"), "export const x = 1;\n");
  await gitIn(work, "add", ".");
  await gitIn(work, "commit", "-qm", "three");
  await gitIn(work, "push", "-q", "origin", "main");
  return { root, origin, clone };
}

function depsFor(cwd: string, env: Record<string, string> = {}): CliDeps {
  return {
    clock: realDeps({}).clock,
    env: childEnv(cwd, env),
    cwd,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: () => {
      throw new Error("never");
    },
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("never");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
  };
}

const CARD = "Repo: main\n\n1. [unit] Edit `src/new-file.ts`.\n";

const home = () => tempDir("devd-home-");

function configFor(clone: string) {
  return Config.parse({ projects: { p: { repo: clone, repos: { main: { path: clone } } } } });
}

async function state(clone: string) {
  return Promise.all([
    gitIn(clone, "rev-parse", "HEAD"),
    gitIn(clone, "rev-parse", "refs/heads/main"),
    gitIn(clone, "status", "--porcelain"),
    gitIn(clone, "diff", "--cached"),
  ]);
}

test("a name added on origin is found in a clone that is behind", async () => {
  const { clone } = await behindClone();
  const run = (args: readonly string[], limitMs: number) => gitRunnerRun(clone, args, limitMs);
  const r = await names?.nameCheck("Edit `src/new-file.ts`.\n", run, 5000);
  expect(r?.found).toEqual(["src/new-file.ts"]);
  expect(r?.missing).toEqual([]);
  expect(r?.skipped).toBeNull();
  expect(r?.unreadable).toBeUndefined();
  expect(r?.stale).toBeUndefined();
});

async function gitRunnerRun(cwd: string, args: readonly string[], limitMs: number) {
  const run = names?.gitNameRun(depsFor(cwd), Config.parse({}), home(), cwd);
  if (run === undefined) throw new Error("gitNameRun is not exported");
  return run(args, limitMs);
}

test("a failed fetch is one high finding and no missing name", async () => {
  const { clone, origin } = await behindClone();
  rmSync(origin, { recursive: true });
  const r = await names?.checkedNames(depsFor(clone), configFor(clone), home(), CARD, "p");
  expect(r?.findings).toHaveLength(1);
  expect(r?.findings[0]).toContain("[high]");
  expect(r?.findings[0]).toContain(`\`${clone}\``);
  expect(r?.findings[0]).toContain("may be behind origin");
  expect(r?.missing).toEqual([]);
  expect(r?.found).toEqual([]);
});

test("a fetch that runs out of time is one high finding, not a skipped notice", async () => {
  const { clone, root } = await behindClone();
  const bin = join(root, "bin");
  mkdirSync(bin);
  const real = tool("git");
  writeFileSync(
    join(bin, "git"),
    // hygiene-allow real-deadline: the stub sleeps past the 5 s limit of the name check on purpose.
    `#!/bin/sh\nfor a in "$@"; do [ "$a" = fetch ] && exec sleep 30; done\nexec ${real} "$@"\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  const deps = depsFor(clone, { PATH: withPath(bin) });
  const r = await names?.checkedNames(deps, configFor(clone), home(), CARD, "p");
  expect(r?.findings).toHaveLength(1);
  expect(r?.findings[0]).toContain("may be behind origin");
  expect(r?.missing).toEqual([]);
  expect(r?.skipped).toBeNull();
}, 30_000);

test("the check leaves the working tree, branch and index of the clone as they were", async () => {
  const { clone } = await behindClone();
  writeFileSync(join(clone, "dirty.txt"), "uncommitted\n");
  const before = await state(clone);
  const r = await names?.checkedNames(depsFor(clone), configFor(clone), home(), CARD, "p");
  expect(r?.found).toEqual(["src/new-file.ts"]);
  expect(await state(clone)).toEqual(before);
});

test("with a pinned commit no fetch runs and the commit is read", async () => {
  const { clone } = await behindClone();
  const head = (await gitIn(clone, "rev-parse", "HEAD")).trim();
  const tracking = await gitIn(clone, "rev-parse", "origin/main");
  const seen: string[] = [];
  const run = async (args: readonly string[], limitMs: number) => {
    seen.push(args[0] ?? "");
    return gitRunnerRun(clone, args, limitMs);
  };
  const text = "Edit `src/new-file.ts`.\n";
  const r = await names?.nameCheck(text, run, 5000, undefined, head);
  expect(seen).not.toContain("fetch");
  expect(seen).toContain("ls-tree");
  expect(r?.missing).toEqual(["src/new-file.ts"]);
  expect(await gitIn(clone, "rev-parse", "origin/main")).toBe(tracking);
});

test("a fetch that exits 1 is a stale result, not a pass", async () => {
  const { clone, root } = await behindClone();
  const bin = join(root, "bin");
  mkdirSync(bin);
  const real = tool("git");
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nfor a in "$@"; do [ "$a" = fetch ] && exit 1; done\nexec ${real} "$@"\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  const deps = depsFor(clone, { PATH: withPath(bin) });
  const r = await names?.checkedNames(deps, configFor(clone), home(), CARD, "p");
  expect(r?.findings).toHaveLength(1);
  expect(r?.findings[0]).toContain("may be behind origin");
  expect(r?.missing).toEqual([]);
});
