import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DAY = 86_400_000;
const NOW = 1_000 * DAY;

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
  projects: { p: { repo: "/r/o/one", connection: "one" } },
};

async function backlogLines(
  cards: readonly { id: string; createdAt?: number }[],
): Promise<string[]> {
  const fake = new FakeTracker([
    { id: "backlog", name: "Backlog", type: "backlog" },
    { id: "todo", name: "Todo" },
    { id: "progress", name: "In Progress" },
    { id: "review", name: "In Review" },
    { id: "done", name: "Done" },
  ]);
  for (const c of cards)
    fake.put(
      c.id,
      "Backlog",
      "a card",
      "",
      c.createdAt === undefined ? {} : { createdAt: c.createdAt },
    );
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const { factory } = fakeFactory({ one: fake });
  let out = "";
  const deps: CliDeps = {
    clock: new FakeClock(NOW),
    env: { HOME: home, DEVD_TEST_KEY: "k" },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: () => null,
    tracker: factory,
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
  const code = await main(["card", "list", "--backlog", "--project", "p"], deps);
  expect(code).toBe(0);
  return out.trimEnd().split("\n");
}

describe("card list --backlog age column", () => {
  test("a card created 3 days ago ends in 3d", async () => {
    const lines = await backlogLines([{ id: "A-1", createdAt: NOW - 3 * DAY }]);
    expect(lines.map((l) => l.split("  ").at(-1))).toEqual(["3d"]);
  });

  test("a card with a missing or 0 creation time ends in unknown", async () => {
    const lines = await backlogLines([
      { id: "A-1" },
      { id: "A-2", createdAt: 0 },
      { id: "A-3", createdAt: NOW - 3 * DAY },
    ]);
    const ageOf = (id: string) =>
      lines
        .find((l) => l.startsWith(`${id}  `))
        ?.split("  ")
        .at(-1);
    expect([ageOf("A-1"), ageOf("A-2"), ageOf("A-3")]).toEqual(["unknown", "unknown", "3d"]);
  });
});
