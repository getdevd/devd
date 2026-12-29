/**
 * An Engineer launch with no effort key leaves the effort to the user's settings.json:
 * the file stays as it was, the launch sets no effort, and a fake claude run with the
 * child env and argv reports the settings.json value. (The other launch tests are in
 * test/unit/sessions.)
 */
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";
import { claudeLaunch } from "../../../src/sessions/claude/launch.ts";
import type { SessionSpec } from "../../../src/sessions/runner.ts";
import { childEnv } from "../../helpers/env.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";

/** Reports the effective effort: the env value if set, else the settings.json env value. */
const FAKE_CLAUDE = `#!/bin/sh
if [ -n "$CLAUDE_CODE_EFFORT_LEVEL" ]; then echo "$CLAUDE_CODE_EFFORT_LEVEL"; exit 0; fi
sed -n 's/.*"CLAUDE_CODE_EFFORT_LEVEL"[^"]*"\\([^"]*\\)".*/\\1/p' "$HOME/.claude/settings.json"
`;

function fixture() {
  const home = tempDir("devd-inherit-");
  mkdirSync(join(home, ".claude"));
  const settings = join(home, ".claude", "settings.json");
  writeFileSync(
    settings,
    JSON.stringify({ model: "x", env: { KEEP: "1", CLAUDE_CODE_EFFORT_LEVEL: "high" } }),
  );
  const claude = join(home, "claude");
  writeFileSync(claude, FAKE_CLAUDE);
  chmodSync(claude, 0o755);
  const spec: SessionSpec = {
    target: { role: "engineer", card: LinearId.parse("A-1") },
    cwd: home,
    rolePromptFile: join(home, "role.md"),
    firstMessage: "go",
    // The parent env holds no effort variable.
    env: { HOME: home, PATH: childEnv(home).PATH ?? "", XDG_RUNTIME_DIR: "/run/user/1000" },
    tools: { mcpServers: {}, allowedTools: [] },
  };
  return { settings, claude, spec };
}

/** Runs the fake claude with the child env and the argv after `claude`. */
async function reported(
  claude: string,
  plan: { args: readonly string[]; env: Record<string, string> },
) {
  const res = await run(
    {
      cmd: claude,
      args: plan.args.slice(plan.args.indexOf("claude") + 1),
      purpose: "test: fake claude reports its effort",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; two calls at 1 s stay under the 3 s file budget.
      timeoutMs: 1_000,
      env: plan.env,
    },
    { clock: new SupervisedClock(), logger: new MemoryLogger(new SupervisedClock()) },
  );
  if (!res.ok) throw new Error(res.error.kind);
  expect(res.value.exitCode).toBe(0);
  return res.value.stdout.trim();
}

test("an Engineer with no effort key keeps the effort in settings.json", async () => {
  const { settings, claude, spec } = fixture();
  const before = readFileSync(settings);
  const plan = claudeLaunch(spec, { sessionId: ID, model: "m" });
  expect(readFileSync(settings).equals(before)).toBe(true);
  expect(plan.env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
  const argv = plan.args.slice(plan.args.indexOf("claude") + 1);
  expect(argv).not.toContain("--effort");
  const at = argv.indexOf("--settings");
  if (at >= 0) {
    const carried = JSON.parse(argv[at + 1] ?? "{}");
    expect(carried.env?.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
  }
  expect(await reported(claude, plan)).toBe("high");
});

test("the same fake claude reports the launch value when the launch sets one", async () => {
  const { claude, spec } = fixture();
  const plan = claudeLaunch(spec, { sessionId: ID, model: "m", effort: "low" });
  expect(await reported(claude, plan)).toBe("low");
});
