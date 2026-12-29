import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const KEY = "sentinel-tick-key";
const ENV_KEY = "sentinel-env-key";
const COMMIT = "b".repeat(40);

async function world(withKeyFile = true) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const keyFile = join(home, "linear.key");
  if (withKeyFile) writeFileSync(keyFile, `${KEY}\n`);
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: "/repo/p", connection: "c" } },
      ...(withKeyFile ? { linear: { key_file: keyFile } } : {}),
    }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  fake.put("A-1", "In Review", "Add the thing", "## Goal\n\nMake it work.\n");
  const { factory } = fakeFactory({ c: fake });
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  const cli = async (argv: readonly string[]) => {
    const deps: CliDeps = {
      clock,
      env: { HOME: home, K: ENV_KEY },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
      tick: {
        seams: {
          scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
          spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        },
      },
    };
    return main(argv, deps);
  };
  return { fake, store, cli, home };
}

const BODY = (pass: string) =>
  `## Goal\n\nMake it work.\n\n## Acceptance criteria\n\nC1 | kind: pre-merge | assert: it works\n   pass: ${pass}\n`;

/** A landed card whose criterion 1 failed, waived by the owner, with the card text stored. */
async function waived() {
  const w = await world();
  const id = CardId.parse("A-1");
  w.store.appendEvent("card.landed", { card: "A-1", connection: "c" });
  w.store.recordLanding(id, COMMIT);
  w.store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "Add the thing",
    description: BODY("old"),
    saved_at: 1,
  });
  w.store.recordPmvVerdict(
    {
      card_id: id,
      commit_sha: COMMIT,
      verdict: "FAIL",
      criteria: JSON.stringify([{ n: 1, verdict: "FAIL", evidence: "no" }]),
    },
    { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
  );
  w.store.close();
  w.fake.put("A-1", "In Review", "Add the thing", BODY("old"));
  expect(
    await w.cli(["pmv", "waive", "--card", "A-1", "--criterion", "1", "--reason", "accepted"]),
  ).toBe(0);
  return w;
}

test("a waived failed criterion lets the tick move the card to Done", async () => {
  const { fake, cli } = await waived();
  expect(await cli(["tick"])).toBe(0);
  expect(fake.cards.get("A-1")?.state.name).toBe("Done");
});

test("a rewrite of the criterion after the waiver keeps the card out of Done", async () => {
  const { fake, cli, home } = await waived();
  const file = join(home, "body.md");
  writeFileSync(file, BODY("new"));
  expect(await cli(["card", "edit", "A-1", "--body-file", file, "--project", "p"])).toBe(0);
  expect(await cli(["tick"])).toBe(0);
  expect(fake.cards.get("A-1")?.state.name).toBe("In Review");
});
