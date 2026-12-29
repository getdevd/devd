/** `card show` shows the red-base hold of a card: the hold is stored under the card key, not the bare id. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const REPO = "git@example.invalid:one.git";
const BASE = "a".repeat(40);

test("card show names the main-red hold of a card whose events use the card key", async () => {
  const fake = new FakeTracker([
    { id: "queued", name: "Queued" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
  ]);
  fake.put("A-4", "Doing", "a card", "# Card\n");
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {
        one: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "DEVD_TEST_KEY",
          states: { ready: "Queued", in_progress: "Doing", in_review: "Checking", done: "Done" },
        },
      },
      projects: { p1: { repo: "/r/o/one", connection: "one" } },
    }),
  );
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.openBaseRedRow(REPO, BASE, "tests/red.test.ts", "failed on main");
  store.appendEvent("verify.held", {
    card: "w_A-4",
    base: BASE,
    repo: REPO,
    incident: `origin:tests/red.test.ts`,
    checks: ["tests/red.test.ts"],
  });
  store.close();
  let out = "";
  const deps: CliDeps = {
    clock,
    env: { HOME: home, DEVD_TEST_KEY: "sekret" },
    cwd: tempDir(),
    out: (t: string) => {
      out += t;
    },
    err: () => {},
    reviewer: new FakeSpecReviewer(() => {
      throw new Error("never");
    }).factory(),
    which: () => null,
    tracker: fakeFactory({ one: fake }).factory,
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
  const code = await main(["card", "show", "A-4", "--project", "p1"], deps);
  expect(code).toBe(0);
  expect(out).toContain("held: ");
});
