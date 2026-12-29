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

async function list(
  cards: readonly { id: string; state: "Backlog" | "Todo" }[],
  flags: string[],
): Promise<string> {
  const fake = new FakeTracker([
    { id: "backlog", name: "Backlog", type: "backlog" },
    { id: "todo", name: "Todo" },
    { id: "progress", name: "In Progress" },
    { id: "review", name: "In Review" },
    { id: "done", name: "Done" },
  ]);
  for (const c of cards) fake.put(c.id, c.state, "a card", "");
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const { factory } = fakeFactory({ one: fake });
  let out = "";
  const never = () => {
    throw new Error("never");
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, DEVD_TEST_KEY: "k" },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: never,
    verifyResults: storedVerifyResults,
    runner: never,
    git: gitRunner,
    codeHost: never,
    readStdin: async () => "",
  };
  expect(await main(["card", "list", "--project", "p", ...flags], deps)).toBe(0);
  return out.trimEnd();
}

const two: { id: string; state: "Backlog" | "Todo" }[] = [
  { id: "A-1", state: "Backlog" },
  { id: "A-2", state: "Backlog" },
];

describe("card list Backlog line", () => {
  test("two Backlog cards and no other card give one line", async () => {
    const out = await list(two, []);
    expect(out.split("\n")).toHaveLength(1);
    expect(out).toContain("2");
    expect(out).toContain("devd card list --backlog");
    expect(out).not.toContain("no cards");
  });

  test("the line comes after a Todo card", async () => {
    const lines = (await list([{ id: "A-3", state: "Todo" }, ...two], [])).split("\n");
    expect(lines[0]).toContain("A-3");
    expect(lines.at(-1)).toContain("devd card list --backlog");
    expect(lines.at(-1)).toContain("2");
  });

  test("an empty Backlog gives no such line", async () => {
    const out = await list([{ id: "A-3", state: "Todo" }], []);
    expect(out).not.toContain("--backlog");
    expect(await list([], [])).toBe("no cards");
  });

  test("--json, --ready and --backlog have no such line", async () => {
    for (const f of [["--json"], ["--ready"], ["--backlog"]]) {
      expect(await list(two, f)).not.toContain("devd card list --backlog");
    }
  });
});
