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
      states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
    },
  },
  projects: { p: { repo: "/r/o/one", connection: "one", tracker_project: "proj-p" } },
};

function rig() {
  const fake = new FakeTracker([
    { id: "backlog", name: "Backlog", type: "backlog" },
    { id: "todo", name: "Todo" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
  ]);
  fake.put("A-1", "Todo", "one", "", { projectId: "proj-p" });
  fake.put("A-2", "Todo", "two", "", { projectId: "proj-p" });
  fake.put("B-9", "Todo", "other", "", { projectId: "proj-q" });
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const body = join(home, "b.md");
  writeFileSync(body, "## Goal\nx");
  const { factory } = fakeFactory({ one: fake });
  async function run(argv: string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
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
    const code = await main(argv, deps);
    return { code, out, err };
  }
  const create = (...extra: string[]) =>
    run([
      ...["card", "create", "New card", "--body-file", body, "--type", "feature"],
      ...["--priority", "medium", "--project", "p", ...extra],
    ]);
  const created = () => fake.calls.filter((c) => c.op === "createCard");
  return { fake, run, create, created };
}

describe("devd card create --blocked-by", () => {
  test("two blockers give one card and both blocks links", async () => {
    const t = rig();
    const r = await t.create("--blocked-by", "A-1", "--blocked-by", "A-2");
    expect(r.code).toBe(0);
    expect(t.created()).toHaveLength(1);
    expect(t.fake.links).toHaveLength(2);
    const ids = new Set(t.fake.links.map((l) => l.blocker));
    expect(ids).toEqual(new Set(["A-1", "A-2"]));
    const blocked = new Set(t.fake.links.map((l) => l.blocked));
    expect(blocked.size).toBe(1);
    expect(r.out).toContain([...blocked][0] ?? "none");
  });

  test("a bad blocker fails the create and writes no card", async () => {
    const t = rig();
    const r = await t.create("--blocked-by", "A-1", "--blocked-by", "B-9");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("B-9");
    expect(t.created()).toHaveLength(0);
    expect(t.fake.links).toEqual([]);
  });

  test("the usage lists the repeatable flag", async () => {
    const r = await rig().run(["card"]);
    expect(r.out + r.err).toContain("--blocked-by <id>");
    expect(r.out + r.err).toContain("more than once");
  });
});
