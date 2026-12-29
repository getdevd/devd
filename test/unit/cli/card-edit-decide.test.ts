import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "MOX",
  api_key_env: "DEVD_TEST_KEY",
  states: {
    ready: "Queued",
    in_progress: "Doing",
    in_review: "Checking",
    done: "Done",
    backlog: "Parked",
  },
};
const config = {
  connections: { one: connection },
  projects: { p1: { repo: "/r/o/one", connection: "one" } },
};
const CARD = "MOX-5000";
const TEXT = `## Goal\n\ng\n\n## Decided\n\nD1 | scope: any | topic: old | reason: r\n\n## Open decisions\n\nO1 | who: owner | topic: spend cap | needed: yes or no\n\n## Acceptance criteria\n\nC1 | kind: pre-merge | assert: x\n`;

async function edit(...more: string[]) {
  const fake = new FakeTracker([
    { id: "parked", name: "Parked", type: "backlog" },
    { id: "queued", name: "Queued" },
  ]);
  fake.put("MOX-5000", "Parked", "t", TEXT);
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const body = join(home, "body.md");
  writeFileSync(body, TEXT);
  const { factory } = fakeFactory({ one: fake });
  let err = "";
  const deps: CliDeps = {
    clock: new FakeClock(5_000),
    env: { HOME: home, DEVD_TEST_KEY: "k" },
    cwd: "/nonexistent",
    out: () => {},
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
  const code = await main(
    ["card", "edit", CARD, "--body-file", body, "--project", "p1", ...more],
    deps,
  );
  const sent = fake.calls.flatMap((c) => (c.op === "updateCard" ? [c.description ?? ""] : []));
  return { code, err, sent };
}

const sections = async () => {
  const m = await import("../../../src/core/card-sections.ts");
  expect(m.openDecisionFindings).toBeDefined();
  return m;
};

describe("devd card edit --decide", () => {
  test("moves the open owner line into Decided as the next D line", async () => {
    const { openDecisionFindings, parseDecided } = await sections();
    const r = await edit("--decide", "O1", "--answer", "yes, 20 USD");
    expect(r.code).toBe(0);
    const text = r.sent[0] ?? "";
    expect(text).not.toContain("O1 |");
    const decided = parseDecided(text);
    expect(decided.ok && decided.value.map((e) => [e.id, e.topic, e.reason])).toEqual([
      ["D1", "old", "r"],
      ["D2", "spend cap", "yes, 20 USD"],
    ]);
    expect(openDecisionFindings(text)).toEqual([]);
  });

  test("a body that holds the open line is stored as it is without the flags", async () => {
    const r = await edit();
    const { openDecisionFindings } = await sections();
    expect(r.sent[0]).toContain("O1 | who: owner");
    expect(openDecisionFindings(TEXT)).toEqual(["owner decision open: spend cap"]);
  });

  test("an unknown line, or one flag alone, is refused before the tracker", async () => {
    const unknown = await edit("--decide", "O9", "--answer", "yes");
    expect(unknown.code).not.toBe(0);
    expect(unknown.err).toContain("no open decision O9");
    expect(unknown.sent).toHaveLength(0);
    const alone = await edit("--decide", "O1");
    expect(alone.code).not.toBe(0);
    expect(alone.err).toContain("--decide and --answer go together");
    expect(alone.sent).toHaveLength(0);
  });
});
