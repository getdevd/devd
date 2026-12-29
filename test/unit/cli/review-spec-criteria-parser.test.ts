import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-ready", name: "Ready" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
];
const REFUSAL =
  "devd spawn: refused: card A-1 has no numbered acceptance criteria; nothing was created\n";
const withHeading = (h: string) =>
  `## Goal\n\ng\n\n## Open decisions\n\nnone\n\n## ${h}\n\nC1 | kind: unit | assert: one\nC2 | kind: unit | assert: two\n`;

/** Runs spec review and spawn on one card body; returns what each printed. */
async function both(body: string) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      connections: {
        one: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "KEY_ONE",
          states: {
            ready: "Ready",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { P: { repo: "/p", connection: "one" } },
    }),
  );
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "Ready", "Card", body);
  const { factory } = fakeFactory({ one: tracker });
  const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: PASS", usage: USAGE }));
  const runner = new StubRunner();
  const other = tempDir();
  async function cli(argv: readonly string[], cwd: string) {
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
      env: { HOME: home, KEY_ONE: "k1" },
      cwd,
      out: () => {},
      err: (t) => {
        err += t;
      },
      which: whichAll,
      probe: fakeProbe(),
      version: TEST_VERSION,
      preflightFailures: async () => [],
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: () => NO_GIT,
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, err };
  }
  const path = join(home, "draft.md");
  writeFileSync(path, body);
  const spec = await cli(["review", "spec", "--card", "A-1", "--project", "P"], other);
  const specReviews = reviewer.prompts.length;
  const spawn = await cli(["spawn", "engineer", "--card", "A-1", "--project", "P"], home);
  return { spec, spawn, specReviews };
}

describe("devd review spec: criteria parser shared with spawn", () => {
  test("a ## Criteria heading is refused by admission with spawn's reason", async () => {
    const r = await both(withHeading("Criteria"));
    expect(r.spawn.code).not.toBe(0);
    expect(r.spawn.err).toContain(REFUSAL);
    expect(r.spec.code).not.toBe(0);
    expect(r.spec.err).toContain(REFUSAL);
    expect(r.specReviews).toBe(0);
  });

  test("a ## Acceptance criteria heading is accepted by admission and spawn", async () => {
    const r = await both(withHeading("Acceptance criteria"));
    // Spawn went past its criteria check: it stopped later, at the worktree step.
    expect(r.spawn.err).toContain("could not make the card's worktree");
    expect(r.spawn.err).not.toContain("no numbered acceptance criteria");
    expect(r.spec.err).not.toContain("no numbered acceptance criteria");
    expect(r.spec.err).toBe("");
    expect(r.specReviews).toBe(1);
  });
});
