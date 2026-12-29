import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { NO_REAL_RUN_FINDING } from "../../../src/cli/review-spec-slow.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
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
const REFUSAL =
  "devd card edit: refused: the edit removes the card's last post-deploy criterion; keep it and add a pre-merge real run beside it";
const head = "## Goal\n\ng\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n   pass: ok\n";
const POST =
  "C2 | kind: post-deploy | actor: verifier | host: hq | output: ~/o.txt | assert: live\n   pass: ok\n";
const OLD = `${head}${POST}`;
const RETAGGED = `${head}C2 | kind: pre-merge | assert: live\n   pass: ok\n`;
const ADDED = `${OLD}C3 | kind: pre-merge | assert: run\n   pass: ok\n`;

async function edit(oldText: string, newText: string) {
  const fake = new FakeTracker([
    { id: "parked", name: "Parked", type: "backlog" },
    { id: "queued", name: "Queued" },
  ]);
  fake.put("MOX-5000", "Parked", "t", oldText);
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const body = join(home, "body.md");
  writeFileSync(body, newText);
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
    ["card", "edit", "MOX-5000", "--body-file", body, "--project", "p1"],
    deps,
  );
  const updates = fake.calls.filter((c) => c.op === "updateCard").length;
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(5_000));
  if (!opened.ok) throw new Error("the store did not open");
  const revs = opened.value.eventsOfKind("card.text-rev").length;
  opened.value.close();
  return { code, err, updates, revs };
}

describe("card edit keeps the last post-deploy criterion", () => {
  test("retagging it is refused", async () => {
    const r = await edit(OLD, RETAGGED);
    expect(r.code).toBe(1);
    expect(r.err).toContain(REFUSAL);
    expect(r.updates).toBe(0);
    expect(r.revs).toBe(0);
  });
  test("keeping it and adding a pre-merge run is written", async () => {
    const r = await edit(OLD, ADDED);
    expect(r.code).toBe(0);
    expect(r.updates).toBe(1);
  });
  test("a card with none edits as before", async () => {
    const r = await edit(head, `${head}C2 | kind: unit | assert: b\n   pass: ok\n`);
    expect(r.code).toBe(0);
  });
  test("the finding carries the sentence", () => {
    expect(NO_REAL_RUN_FINDING).toContain(
      "Keep every post-deploy criterion; add the real run as a new criterion.",
    );
  });
});
