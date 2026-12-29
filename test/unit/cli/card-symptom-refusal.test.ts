import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [
  { id: "s-backlog", name: "Backlog", type: "backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
];

function rig() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const config = {
    connections: {
      one: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "DEVD_TEST_KEY",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: {
      p1: { repo: "/r/r/one", connection: "one" },
    },
  } satisfies Config;
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const fake = new FakeTracker(STATES);
  fake.projectList = [{ id: "pid", name: "p1", url: "u" }];
  const { factory } = fakeFactory({ one: fake });
  fake.put("A-9", "Backlog", "old", "old text");
  const body = join(home, "b.md");
  const run = async (argv: readonly string[]) => {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, DEVD_TEST_KEY: "k" },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err };
  };
  const create = (...extra: string[]) =>
    run([
      "card",
      "create",
      "T",
      "--body-file",
      body,
      "--project",
      "p1",
      "--type",
      "bug",
      "--priority",
      "high",
      ...extra,
    ]);
  const text = (t: string) => writeFileSync(body, t);
  const edit = () => run(["card", "edit", "A-9", "--body-file", body, "--project", "p1"]);
  const created = () => fake.calls.filter((c) => c.op === "createCard");
  return { fake, run, create, edit, text, created, home, factory, config };
}

const FAILURE = "# fix\n\nClass of failure: a check runs too late\n";
const VALID = `${FAILURE}\n## Symptom\n\nquery: \`SELECT COUNT(*) FROM events WHERE at > $now - 1000\`\ntoday: 3\n`;
const REFUSED: [string, string][] = [
  ["no Symptom section", FAILURE],
  ["a Symptom with no query line", `${FAILURE}\n## Symptom\n\ntoday: 3\n`],
  [
    "a today that is not a whole number",
    `${FAILURE}\n## Symptom\n\nquery: \`SELECT 1 WHERE $now\`\ntoday: many\n`,
  ],
];

describe("card create and edit check the symptom", () => {
  for (const [name, text] of REFUSED) {
    test(`refuse ${name} and store nothing`, async () => {
      const r = rig();
      r.text(text);
      const made = await r.create();
      expect(made.code).not.toBe(0);
      expect(made.err).toContain("## Symptom");
      expect(r.created()).toHaveLength(0);
      const edited = await r.edit();
      expect(edited.code).not.toBe(0);
      expect(edited.err).toContain("## Symptom");
      expect(r.fake.calls.filter((c) => c.op === "updateCard")).toHaveLength(0);
    });
  }

  test("store a text with a valid Symptom", async () => {
    const r = rig();
    r.text(VALID);
    expect((await r.create()).code).toBe(0);
    expect(r.created()).toHaveLength(1);
    expect((await r.edit()).code).toBe(0);
  });
});
