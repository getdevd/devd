import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { describeCriteriaError, readCriteria } from "../../../src/core/card-criteria.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-ready", name: "Ready" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
];

const fixture = (name: string) =>
  readFileSync(join(import.meta.dir, "../../fixtures/criteria", name), "utf8");

/** Runs spec review, spawn and card edit on one card body; returns what each printed. */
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
    let errText = "";
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
      env: { HOME: home, KEY_ONE: "k1" },
      cwd,
      out: () => {},
      err: (t) => {
        errText += t;
      },
      which: whichAll,
      probe: fakeProbe(),
      version: TEST_VERSION,
      preflightFailures: async () => [],
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: () => async () => err("no git here"),
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, err: errText };
  }
  const path = join(home, "draft.md");
  writeFileSync(path, body);
  const spec = await cli(["review", "spec", path, "--card", "A-1", "--project", "P"], other);
  const specReviews = reviewer.prompts.length;
  const spawn = await cli(["spawn", "engineer", "--card", "A-1", "--project", "P"], home);
  const edit = await cli(["card", "edit", "A-1", "--body-file", path, "--project", "P"], home);
  const updates = tracker.calls.filter((c) => c.op === "updateCard").length;
  return { spec, spawn, edit, updates, specReviews };
}

describe("an unreadable criteria section is refused by the same reason everywhere", () => {
  test("the old-form AGX-334 text: spec review, spawn and card edit refuse; nothing is written", async () => {
    const text = fixture("AGX-334.before.md");
    const parsed = readCriteria(text);
    if (parsed.ok) throw new Error("the fixture must not validate");
    const reason = describeCriteriaError(parsed.error);
    const r = await both(text);
    expect(r.spec.code).not.toBe(0);
    expect(r.spec.err).toContain(reason);
    expect(r.specReviews).toBe(0);
    expect(r.spawn.code).not.toBe(0);
    expect(r.spawn.err).toContain(reason);
    expect(r.edit.code).not.toBe(0);
    expect(r.edit.err).toContain(reason);
    expect(r.updates).toBe(0);
  });

  test("the record-form copy passes all three checks", async () => {
    const r = await both(
      `${fixture("AGX-334.records.md").replace(/^Repo: .*\n+/, "")}\n## Open decisions\n\nnone\n`,
    );
    expect(r.spec.err).toBe("");
    expect(r.specReviews).toBe(1);
    // Spawn went past its criteria check: the refusal it gives is about the spec review, not the form.
    expect(r.spawn.err).not.toContain("criterion record");
    // The edit wrote the text; the later park of the ready card has no backlog state in this fake.
    expect(r.edit.err).not.toContain("criterion record");
    expect(r.updates).toBe(1);
  });
});
