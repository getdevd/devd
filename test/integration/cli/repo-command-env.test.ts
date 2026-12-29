import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { devdTemp } from "../../../src/core/devd-temp.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { inClone } from "../../helpers/clone-config.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ShipRepo, storeReview, withStore } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(50_000);

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
];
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
/** Each stand-in command writes the TMPDIR it got (or `unset`) and one other variable to `file`. */
const record = (file: string): string => `printf '%s|%s' "\${TMPDIR-unset}" "$KEEP_ME" > '${file}'`;

/** A card with stand-in lint and test commands and a pre-push hook, and the real CLI. */
async function rig(tmpFor: (home: string) => string) {
  const repo = await ShipRepo.create(
    { "src/a.txt": "0\n" },
    lastingTempDir("devd-cmd-env-", () => {}),
  );
  const seen = (name: string) => join(repo.home, `seen-${name}`);
  repo.config({
    ship_mode: "direct",
    lint: ["sh", "-c", record(seen("lint"))],
    test: [
      "sh",
      "-c",
      `${record(seen("test"))}; mkdir -p .devd; printf '<testsuites/>' > .devd/junit.xml`,
    ],
    command_timeout_ms: 20_000,
  });
  await repo.commit({ "src/a.txt": "1\n" }, "Change the file\n\nThe file changes.");
  mkdirSync(join(repo.home, ".devd"), { recursive: true });
  writeFileSync(join(repo.home, ".devd", "config.json"), JSON.stringify(inClone(config, repo.dir)));
  const hook = join(repo.dir, ".git", "hooks", "pre-push");
  writeFileSync(hook, `#!/bin/sh\n${record(seen("hook"))}\n`);
  chmodSync(hook, 0o755);
  repo.write(".devd/check.json", JSON.stringify({ no_behaviour: "a fixture change" }));
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "In Progress", "Change", "The file changes.");
  const { factory } = fakeFactory({ one: tracker });
  const clock = new SupervisedClock(10_000);
  const host = new FakeCodeHost(repo.remote, clock);
  const reviewer = new FakeReviewer(() => ok({ message: "{}", usage: null }));
  const callerEnv = {
    ...repo.env(),
    DEVD_TEST_KEY_ONE: "sentinel-value-one",
    KEEP_ME: "kept",
    TMPDIR: tmpFor(repo.home),
  };
  const before = { ...callerEnv };
  async function cli(argv: readonly string[]) {
    let out = "";
    const deps: CliDeps = {
      clock,
      env: callerEnv,
      cwd: repo.dir,
      out: (t) => {
        out += t;
      },
      err: () => {},
      verifyResults: storedVerifyResults,
      codeHost: host.factory(),
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      runner: () => {
        throw new Error("this test never starts a session");
      },
      git: (d) => gitRunner(d),
      readStdin: async () => "",
    };
    return { code: await main(argv, deps), out: out.trim() };
  }
  const read = (name: string) =>
    existsSync(seen(name)) ? readFileSync(seen(name), "utf8") : "none";
  return { repo, cli, read, callerEnv, before };
}

test("lint, tests and the push hook get no session TMPDIR, and the caller env stays as it was", async () => {
  const t = await rig((home) => devdTemp("session", "A-1", { env: { HOME: home } }));
  expect((await t.cli(["verify", "--card", "A-1", "--check", ".devd/check.json"])).code).toBe(0);
  expect(t.read("lint")).toBe("unset|kept");
  const key = await t.repo.key();
  withStore(join(t.repo.home, ".devd", "devd.db"), (s) => {
    storeReview(s, "A-1", key, "PASS");
  });
  const full = await t.cli(["verify", "--full", "--card", "A-1"]);
  expect(full.code).toBe(0);
  expect(t.read("test")).toBe("unset|kept");
  expect((await t.cli(["ship", "A-1", "--project", "p1"])).out).toBe("merged");
  expect(t.read("hook")).toBe("unset|kept");
  expect(t.callerEnv).toEqual(t.before);
});

test("lint, tests and the push hook keep a TMPDIR that is not a session folder", async () => {
  let other = "";
  const t = await rig((home) => {
    other = join(home, "other-tmp");
    mkdirSync(other, { recursive: true });
    return other;
  });
  expect((await t.cli(["verify", "--card", "A-1", "--check", ".devd/check.json"])).code).toBe(0);
  expect(t.read("lint")).toBe(`${other}|kept`);
  const key = await t.repo.key();
  withStore(join(t.repo.home, ".devd", "devd.db"), (s) => {
    storeReview(s, "A-1", key, "PASS");
  });
  const full = await t.cli(["verify", "--full", "--card", "A-1"]);
  expect(full.code).toBe(0);
  expect(t.read("test")).toBe(`${other}|kept`);
  expect((await t.cli(["ship", "A-1", "--project", "p1"])).out).toBe("merged");
  expect(t.read("hook")).toBe(`${other}|kept`);
});
