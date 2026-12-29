import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { codexOnce } from "../../../src/sessions/codex/once.ts";
import { execBounded } from "../../helpers/gate-exec.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("a command that prints 1.3 MB does not cost the call its final answer", async () => {
  const dir = tempDir();
  const script = join(dir, "fake-codex.js");
  writeFileSync(
    script,
    `const ev = (item) => JSON.stringify({ type: "item.completed", item }) + "\\n";
process.stdout.write(ev({ type: "command_execution", id: "c1", aggregated_output: "x".repeat(1_300_000) }));
process.stdout.write(ev({ type: "agent_message", text: '{"pass":true}' }));
process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 3, output_tokens: 2 } }) + "\\n");
`,
  );
  const clock = new FakeClock(1);
  const runner = codexOnce({
    clock,
    logger: new MemoryLogger(clock),
    env: {},
    model: "configured-codex",
    exec: async ({ timeoutMs: _bounded, ...req }) =>
      ok(await execBounded({ ...req, cmd: process.execPath, args: [script] })),
  });
  const result = await runner.once({
    prompt: "check",
    cwd: dir,
    timeoutMs: 321,
    schema: z.object({ pass: z.boolean() }),
  });
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.value.value).toEqual({ pass: true });
    expect(result.value.usage.output_tokens).toBe(2);
  }
});
