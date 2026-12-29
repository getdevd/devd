import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "DEVD_TEST_KEY",
  states: { ready: "Queued", in_progress: "Doing", in_review: "Checking", done: "Done" },
};

const STORED = [
  "# Card",
  "",
  "Done \\*not\\* yet, tag [unit] and \\[x\\] here.",
  "",
  "1. \\[unit\\] first criterion",
  "2. [post-deploy] second criterion",
  "",
].join("\n");

function setup() {
  const fake = new FakeTracker([
    { id: "queued", name: "Queued" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
  ]);
  fake.put("A-4", "Doing", "a card", STORED);
  fake.comments.push({ id: "A-4", body: "a plain comment" });
  fake.comments.push({ id: "A-4", body: "Post-merge report: all **good**" });
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: { one: connection },
      projects: { p1: { repo: "/r/o/one", connection: "one" } },
    }),
  );
  const { factory } = fakeFactory({ one: fake });
  async function cli(argv: readonly string[]) {
    let out = "";
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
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
      tracker: factory,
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
    const code = await main(argv, deps);
    return { code, out };
  }
  return { home, cli };
}

test("card show --body --json gives the stored description and survives an edit", async () => {
  const t = setup();
  const show = async () => {
    const r = await t.cli(["card", "show", "A-4", "--body", "--json", "--project", "p1"]);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.out);
    return { description: String(parsed.description), comments: parsed.comments };
  };
  const first = await show();
  expect(first.description).toBe(STORED);
  expect(first.comments).toEqual(["a plain comment", "Post-merge report: all **good**"]);

  const file = join(t.home, "body.md");
  writeFileSync(file, first.description);
  const edited = await t.cli(["card", "edit", "A-4", "--body-file", file, "--project", "p1"]);
  expect(edited.code).toBe(0);
  const second = await show();
  expect(second.description).toBe(first.description);
});

test("tl-reference.md names the description field of card show --body --json", () => {
  const text = readFileSync(join(REPO_ROOT, "roles", "tl-reference.md"), "utf8");
  const bullets = text.split("\n").filter((l) => l.startsWith("- "));
  expect(
    bullets.some(
      (b) =>
        b.includes("`devd review spec`") &&
        b.includes("`devd card edit --body-file`") &&
        b.includes("from the `description` field: `devd card show <id> --body --json") &&
        b.includes("the plain `--body` output adds the card line"),
    ),
  ).toBe(true);
});
