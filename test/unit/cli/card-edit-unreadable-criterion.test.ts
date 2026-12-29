import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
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
const head = "## Goal\n\ng\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n   pass: ok\n";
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

const BAD = "7. [post-deploy] Staging";
const GOOD = `${head}C2 | kind: unit | assert: b\n   pass: ok\n`;

describe("card edit refuses a criterion line that is not a record", () => {
  test("an old numbered line is refused, names the line, stores nothing", async () => {
    const r = await edit(head, `${head}${BAD}\n`);
    expect(r.code).toBe(1);
    expect(r.err).toContain("malformed criterion record, line 9");
    expect(r.err).toContain(BAD);
    expect(r.updates).toBe(0);
    expect(r.revs).toBe(0);
  });
  test("a text whose criteria all parse is stored", async () => {
    const r = await edit(head, GOOD);
    expect(r.code).toBe(0);
    expect(r.updates).toBe(1);
  });
  test("a text with no criteria section is stored", async () => {
    const r = await edit(head, "## Goal\n\ng\n\nSee [post-deploy] in a sentence.\n");
    expect(r.code).toBe(0);
    expect(r.updates).toBe(1);
  });
});
