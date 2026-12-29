import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ZodType } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const FIXTURE = join(import.meta.dir, "../../fixtures/answerer-replay/small-set.json");
const DECISIONS = "# Decisions\nUse bun, not npm.\n";
const ROW = {
  provider: "anthropic",
  model: "fake-model",
  effective_from: "2026-01-01",
  input: 0,
  cache_write: 0,
  cache_read: 0,
  output: 0,
  source: "test",
};

function world(model: string) {
  const root = tempDir();
  const home = join(root, ".devd");
  mkdirSync(home);
  writeFileSync(join(home, "config.json"), JSON.stringify({ claude_model: "claude-opus-5-5" }));
  writeFileSync(join(home, "decisions.md"), DECISIONS);
  writeFileSync(join(home, "prices.json"), JSON.stringify({ rows: [ROW] }));
  const clock = new FakeClock(Date.UTC(2026, 11, 1));
  const usage = {
    input_tokens: 10,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 1,
  };
  const runner = Object.assign(new StubRunner(), {
    once: async (req: { schema: ZodType }) =>
      ok({
        value: req.schema.parse({ action: "escalate", option: "", quote: "", text: "" }),
        usage,
      }),
  });
  const never = (what: string) => () => {
    throw new Error(`no ${what}`);
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: root },
    cwd: root,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never("tracker"),
    reviewer: never("reviewer"),
    verifyResults: never("verify"),
    runner: () => runner,
    codeHost: never("code host"),
    git: gitRunner,
    readStdin: async () => "",
  };
  const run = () => main(["eval", "answerer-replay", "--cases", FIXTURE, "--model", model], deps);
  const events = () => {
    const store = Store.openAt(join(home, "devd.db"), undefined, clock);
    if (!store.ok) return [];
    const all = store.value.eventsOfKind("answerer.replay");
    store.value.close();
    return all;
  };
  return { run, events, home };
}

describe("answerer replay event", () => {
  test("a run appends one event with the counts, model and cost only", async () => {
    const w = world("fake-model");
    expect(await w.run()).toBe(0);
    const events = w.events();
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toEqual({ cases: 6, scored: 6, model: "fake-model", cost: 0 });
  });

  test("a run that stops before its first call writes no event", async () => {
    const w = world("no-such-model");
    expect(await w.run()).not.toBe(0);
    expect(w.events()).toHaveLength(0);
  });
});
