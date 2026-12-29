/** A card worktree takes its repo config from the primary checkout, never from a copy of its own. */
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shipDeadlineMs } from "../../../src/cli/ship.ts";
import { loadRepoConfig, repoConfigLocation, repoConfigPath } from "../../../src/core/config.ts";
import { runSync } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { readChange } from "../../../src/gates/review/change.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import * as checksWorld from "../../helpers/checks-world.ts";
import { childEnv } from "../../helpers/env.ts";
import { storeReview } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

function sh(cwd: string, ...args: string[]): string {
  const r = runSync(
    [
      "git",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    // hygiene-allow real-deadline: a kill limit for a git child that ends at once.
    { cwd, timeoutMs: 30_000 },
  );
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} exited ${r.exitCode}`);
  return r.stdout.trim();
}

const config = (extra: object) =>
  JSON.stringify({ lint: ["true"], test: ["true"], test_report: ".devd/junit.xml", ...extra });

function world(primaryConfig: string | null) {
  const dir = tempDir("own-config-");
  const repo = join(dir, "repo");
  mkdirSync(repo);
  sh(repo, "init", "-q", "-b", "trunk");
  writeFileSync(join(repo, ".gitignore"), ".devd/\n");
  writeFileSync(join(repo, "a.txt"), "a\n");
  sh(repo, "add", "-A");
  sh(repo, "commit", "-q", "-m", "Start");
  if (primaryConfig !== null) {
    mkdirSync(join(repo, ".devd"), { recursive: true });
    writeFileSync(join(repo, ".devd", "config.json"), primaryConfig);
  }
  const wt = join(repo, ".devd", "worktrees", "X-1");
  sh(repo, "worktree", "add", "-q", wt, "-b", "devd/X-1");
  mkdirSync(join(wt, ".devd"), { recursive: true });
  writeFileSync(
    join(wt, ".devd", "config.json"),
    config({
      lint: ["echo", "copy"],
      test: ["echo", "copy-test"],
      default_branch: "copy-branch",
      ship_mode: "direct",
      ship_checks: ["copy-check"],
    }),
  );
  return { repo, wt };
}

const commonOf = (cwd: string) =>
  sh(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");

describe("the repo config of a card worktree", () => {
  const PRIMARY = config({
    lint: ["echo", "primary"],
    test: ["echo", "primary-test"],
    default_branch: "trunk",
    ship_mode: "pr",
    ship_checks: ["primary-check"],
  });

  /** What verify (lint, test), ship (ship_mode, ship_checks) and review (default_branch) read. */
  function settings(wt: string) {
    const loaded = loadRepoConfig(repoConfigPath(wt, commonOf(wt)), wt);
    if (!loaded.ok) throw new Error("the config did not load");
    const c = loaded.value;
    return [c.lint, c.test, c.ship_mode, c.ship_checks, c.default_branch];
  }
  const PRIMARY_SETTINGS = [
    ["echo", "primary"],
    ["echo", "primary-test"],
    "pr",
    ["primary-check"],
    "trunk",
  ];

  test("verify, ship and review read the primary checkout's settings, not the copy's", () => {
    const { repo, wt } = world(PRIMARY);
    expect(repoConfigPath(wt, commonOf(wt))).toBe(join(repo, ".devd", "config.json"));
    expect(settings(wt)).toEqual(PRIMARY_SETTINGS);
  });

  test("it holds after .git of the worktree is replaced by a new repository", () => {
    const { repo, wt } = world(PRIMARY);
    rmSync(join(wt, ".git"), { force: true });
    sh(wt, "init", "-q");
    expect(repoConfigLocation(wt, commonOf(wt)).path).toBe(join(repo, ".devd", "config.json"));
    expect(settings(wt)).toEqual(PRIMARY_SETTINGS);
  });

  test("with no file in the primary checkout the primary path is named, not the copy", () => {
    const { repo, wt } = world(null);
    const location = repoConfigLocation(wt, commonOf(wt));
    expect(location.path).toBe(join(repo, ".devd", "config.json"));
    const loaded = loadRepoConfig(location.path, wt);
    expect(loaded.ok).toBe(false);
  });

  test("review takes default_branch from the primary checkout", async () => {
    const { wt } = world(config({ default_branch: "trunk" }));
    writeFileSync(join(wt, "n.txt"), "n\n");
    sh(wt, "add", "-A");
    sh(wt, "commit", "-q", "-m", "Add n");
    const change = await readChange(wt, undefined, {
      clock: new SupervisedClock(),
      logger: { log: () => {} },
    });
    // A base of "copy-branch" does not exist: reading it would fail.
    expect(change.ok).toBe(true);
  });

  test("a checkout that is its own primary reads its own file", () => {
    const { repo } = world(config({ lint: ["echo", "primary"] }));
    expect(repoConfigPath(repo, commonOf(repo))).toBe(join(repo, ".devd", "config.json"));
  });
});

const MAIN = join(import.meta.dir, "..", "..", "..", "src", "cli", "main.ts");

/** Runs the real CLI in the worktree with a scratch devd home; the output goes to a file. */
function devd(wt: string, home: string, args: string[]) {
  const out = join(home, "out.txt");
  const r = runSync(["sh", "-c", `exec "$@" > '${out}' 2>&1`, "sh", "bun", MAIN, ...args], {
    cwd: wt,
    env: childEnv(home, { DEVD_HOME: join(home, ".devd") }),
    // hygiene-allow real-deadline: a kill limit for the CLI child.
    timeoutMs: 120_000,
  });
  return { code: r.exitCode, text: existsSync(out) ? readFileSync(out, "utf8") : "" };
}

describe("verify, ship and review after the .git of the worktree is replaced", () => {
  function replaced() {
    const dir = tempDir("own-config-cli-");
    const marker = join(dir, "lint.marker");
    const lint = (who: string, code: number) => [
      "sh",
      "-c",
      `echo ${who} >> '${marker}'; exit ${code}`,
    ];
    const w = world(
      config({
        lint: lint("primary", 1),
        default_branch: "trunk",
        ship_mode: "pr",
        command_timeout_ms: 7000,
      }),
    );
    writeFileSync(
      join(w.wt, ".devd", "config.json"),
      config({
        lint: lint("copy", 0),
        default_branch: "copy-branch",
        ship_mode: "direct",
        command_timeout_ms: 9000,
      }),
    );
    rmSync(join(w.wt, ".git"), { force: true });
    sh(w.wt, "init", "-q", "-b", "trunk");
    sh(w.wt, "add", "a.txt");
    sh(w.wt, "commit", "-q", "-m", "Start");
    sh(w.wt, "checkout", "-q", "-b", "devd/X-1");
    writeFileSync(join(w.wt, "n.txt"), "n\n");
    sh(w.wt, "add", "n.txt");
    sh(w.wt, "commit", "-q", "-m", "Add n");
    const home = join(dir, "home");
    mkdirSync(join(home, ".devd"), { recursive: true });
    return { ...w, home, marker };
  }

  test("verify runs the lint command of the primary checkout only", () => {
    const { wt, home, marker } = replaced();
    const check = join(home, "check.json");
    writeFileSync(check, JSON.stringify({ no_behaviour: "a note" }));
    const r = devd(wt, home, ["verify", "--card", "X-1", "--check", check]);
    const ran = existsSync(marker) ? readFileSync(marker, "utf8") : "";
    expect(ran).toContain("primary");
    expect(ran).not.toContain("copy");
    expect(r.code).not.toBe(0);
  });

  test("verify --full runs the test command of the primary checkout only", () => {
    const dir = tempDir("own-config-full-");
    const marker = join(dir, "test.marker");
    const testCmd = (who: string) => ["sh", "-c", `echo ${who} >> '${marker}'`];
    const w = world(config({ test: testCmd("primary"), default_branch: "trunk" }));
    writeFileSync(
      join(w.wt, ".devd", "config.json"),
      config({ test: testCmd("copy"), default_branch: "copy-branch" }),
    );
    rmSync(join(w.wt, ".git"), { force: true });
    sh(w.wt, "init", "-q", "-b", "trunk");
    sh(w.wt, "add", "a.txt");
    sh(w.wt, "commit", "-q", "-m", "Start");
    sh(w.wt, "checkout", "-q", "-b", "devd/X-1");
    writeFileSync(join(w.wt, "n.txt"), "n\n");
    sh(w.wt, "add", "n.txt");
    sh(w.wt, "commit", "-q", "-m", "Add n");
    const home = join(dir, "home");
    mkdirSync(join(home, ".devd"), { recursive: true });
    const check = join(home, "check.json");
    writeFileSync(check, JSON.stringify({ no_behaviour: "a note" }));
    devd(w.wt, home, ["verify", "--card", "X-1", "--check", check]);
    // The full run needs a PASS review of this base and tree.
    const store = Store.open(join(home, ".devd", "devd.db"), new SupervisedClock());
    if (!store.ok) throw new Error(store.error.kind);
    storeReview(
      store.value,
      "X-1",
      { base: sh(w.wt, "merge-base", "HEAD", "trunk"), tree: sh(w.wt, "rev-parse", "HEAD^{tree}") },
      "PASS",
    );
    store.value.close();
    devd(w.wt, home, ["verify", "--full", "--card", "X-1"]);
    const ran = existsSync(marker) ? readFileSync(marker, "utf8") : "";
    expect(ran).toContain("primary");
    expect(ran).not.toContain("copy");
  });

  test("ship opens its context with ship_mode and ship_checks of the primary checkout", async () => {
    const dir = tempDir("own-config-ship-");
    const primary = join(dir, "repo");
    mkdirSync(join(primary, ".devd"), { recursive: true });
    writeFileSync(
      join(primary, ".devd", "config.json"),
      config({ ship_mode: "pr", ship_checks: ["primary-check"] }),
    );
    // The fake git of the world names a .git inside the worktree, as a replaced .git does.
    const wt = join(primary, ".devd", "worktrees", "A-1");
    const w = await checksWorld.world({
      root: wt,
      config: { ship_mode: "direct", ship_checks: ["copy-check"] },
    });
    expect(w.ctx.config.ship_mode).toBe("pr");
    expect(w.ctx.config.ship_checks).toEqual(["primary-check"]);
  });

  test("ship takes the deadline of its hook from the primary checkout", async () => {
    const { wt } = replaced();
    const hook = join(wt, ".git", "hooks", "pre-push");
    mkdirSync(join(wt, ".git", "hooks"), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\nexit 0\n");
    chmodSync(hook, 0o755);
    expect(
      await shipDeadlineMs(
        gitRunner({
          clock: new SupervisedClock(),
          logger: { log: () => {} },
          env: childEnv(wt),
        }),
        wt,
        undefined,
      ),
    ).toBe(7000);
  });

  test("review reads default_branch from the primary checkout", async () => {
    const { wt } = replaced();
    const change = await readChange(wt, undefined, {
      clock: new SupervisedClock(),
      logger: { log: () => {} },
    });
    // A base of "copy-branch" does not exist: reading it would fail.
    expect(change.ok).toBe(true);
  });
});
