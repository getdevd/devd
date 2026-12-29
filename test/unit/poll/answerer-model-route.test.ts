import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ZodType } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type AnswererDeps, answerAsks } from "../../../src/poll/answerer.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { liveSender } from "../../helpers/live-sender.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Req = Parameters<SessionRunner["once"]>[0];
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
const REGISTRY: NonNullable<AnswererDeps["registry"]> = [
  { alias: "luna", provider: "openai", model: "gpt-6.2-luna", runner: "codex" },
  { alias: "haiku", provider: "anthropic", model: "claude-haiku-5-5" },
];

function runner() {
  const models: (string | undefined)[] = [];
  const stub = Object.assign(new StubRunner(), { models });
  Object.defineProperty(stub, "once", {
    value: async (req: Req & { schema: ZodType }) => {
      stub.models.push(req.model);
      return ok({ value: req.schema.parse({ items: [] }), usage: USAGE });
    },
  });
  return stub;
}

function setup(model: string) {
  const root = tempDir();
  const home = join(root, ".devd");
  mkdirSync(home);
  writeFileSync(join(home, "decisions.md"), "Use bun, not npm.\n");
  const clock = new FakeClock(Date.UTC(2026, 9, 20, 12));
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  liveSender(opened.value, "eng:A-1");
  opened.value.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "eng:A-1",
    to: "em",
    text: "which package manager?",
  });
  const claude = runner();
  const codex = runner();
  const run = () =>
    answerAsks({
      store: opened.value,
      clock,
      runner: claude,
      codexRunner: codex,
      registry: REGISTRY,
      answerer: { model, daily_cap: 10 },
      projects: [],
      home,
      cwd: root,
    });
  return { claude, codex, run };
}

test("a GPT alias goes to the codex runner with the resolved model name", async () => {
  const t = setup("luna");
  expect(await t.run()).toEqual([]);
  expect(t.codex.models).toEqual(["gpt-6.2-luna"]);
  expect(t.claude.models).toEqual([]);
});

test("a Claude alias goes to the Claude runner", async () => {
  const a = setup("haiku");
  await a.run();
  expect(a.claude.models).toEqual(["claude-haiku-5-5"]);
  expect(a.codex.models).toEqual([]);
});

test("an unknown model id gives one warning and calls no runner", async () => {
  const t = setup("mystery-9");
  const warnings = await t.run();
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("mystery-9");
  expect(t.claude.models).toEqual([]);
  expect(t.codex.models).toEqual([]);
});
