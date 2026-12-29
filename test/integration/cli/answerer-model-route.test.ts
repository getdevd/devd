import { expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { checkSessions } from "../../../src/cli/poll.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { err, ok } from "../../../src/core/result.ts";
import * as runModule from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { childEnv } from "../../helpers/env.ts";
import { liveSender } from "../../helpers/live-sender.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { startHome } from "../../helpers/test-home.ts";
import { tempDir } from "../../helpers/tmp.ts";

const QUOTE = "Ops may spend 1 USD more on a staging run.";
const DECISIONS = `- ${QUOTE} (decision d-00000001, added 2026-11-01, scope ops)\n`;

// Fixture: ops ask "can I spend 1 USD more on a staging run?", one decision line, answerer
// recipients ["ops"]. Config: answerer.model "luna"; model_registry maps alias "luna" to
// provider openai, model "gpt-6.1-sol", runner codex (the alias shares no prefix with the model),
// plus the claude-opus-5-5 alias the config needs.
// Baseline, recorded 2026-12-13: this same file, copied into a clean origin/main checkout of
// 2f16cf28c and run with `bun test`, fails. The poll pass sends the GPT alias to the Claude
// runner, and the warning on stderr reads: "answerer: the one-shot call failed: the Claude
// runner got model luna". With the change, the Claude runner is never called.
test("a poll pass with a GPT answerer model id starts the codex runner and never the claude runner", async () => {
  const root = tempDir();
  const home = join(root, ".devd");
  mkdirSync(home);
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      projects: { devd: { repo: "/r/o/d" } },
      answerer: { model: "luna", recipients: ["ops"] },
      model_registry: [
        { alias: "claude-opus-5-5", provider: "anthropic", model: "claude-opus-5-5" },
        { alias: "luna", provider: "openai", model: "gpt-6.1-sol", runner: "codex" },
      ],
    }),
  );
  writeFileSync(join(home, "decisions.md"), DECISIONS);
  const clock = new FakeClock(Date.UTC(2026, 9, 20, 12));
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  liveSender(store, "eng:A-1");
  const ask = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "eng:A-1",
    to: "ops",
    text: "can I spend 1 USD more on a staging run?",
  });
  const reply = JSON.stringify({
    items: [{ id: ask, action: "answer", quote: QUOTE, text: "Yes, within 1 USD." }],
  });
  const runner = new StubRunner();
  const claudeCalls: (string | undefined)[] = [];
  Object.defineProperty(runner, "once", {
    value: async (req: { model?: string }) => {
      claudeCalls.push(req.model);
      return err({ kind: "once-failed", detail: `the Claude runner got model ${req.model}` });
    },
  });
  const spawned: string[][] = [];
  // The codex process is not started: the spy records the arguments and returns one fixed reply.
  const fixed = [
    { type: "item.completed", item: { type: "agent_message", text: reply } },
    {
      type: "turn.completed",
      usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 },
    },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");
  const spy = spyOn(runModule, "run").mockImplementation(async (req) => {
    spawned.push([...(req.args ?? [])]);
    return ok({
      pid: 1,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: fixed,
      stderr: "",
      truncated: false,
      durationMs: 1,
    });
  });
  const cwd = join(root, "cwd");
  mkdirSync(cwd);
  const deps: CliDeps = {
    clock,
    env: childEnv(startHome, { DEVD_HOME: home }),
    cwd,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: () => {
      throw new Error("no verify");
    },
    runner: () => runner,
    codeHost: () => {
      throw new Error("no code host");
    },
    git: gitRunner,
    readStdin: async () => "",
  };
  const cfg = loadConfig(join(home, "config.json"));
  expect(cfg.ok).toBe(true);
  if (!cfg.ok) return;
  await checkSessions(deps, cfg.value, async () => ok({ rows: [], warnings: [] }));
  spy.mockRestore();
  expect(claudeCalls).toEqual([]);
  const codex = spawned.find((a) => a.includes("--output-schema"));
  expect(codex?.[codex.indexOf("-m") + 1]).toBe("gpt-6.1-sol");
}, 20_000);
