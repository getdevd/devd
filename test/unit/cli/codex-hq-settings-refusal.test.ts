import { expect, test } from "bun:test";
import { join } from "node:path";
import { engineerStart, spawnChoice } from "../../../src/cli/spawn.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { type SessionRow, Store } from "../../../src/core/store.ts";
import { launchSettingsRefusal } from "../../../src/sessions/lifecycle.ts";
import { tempDir } from "../../helpers/tmp.ts";

const card = LinearId.parse("MOX-7");
const registry = [
  { alias: "sonnet", provider: "anthropic", model: "claude-sonnet-5-5" },
  { alias: "cx", provider: "openai", model: "gpt-6", runner: "codex" },
];
const cfg = (extra: object) =>
  Config.parse({
    claude_model: "sonnet",
    model_registry: registry,
    engineer_runners: { codex: { home: tempDir() } },
    ...extra,
  });
const store = () => {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
};
const baseRow: SessionRow = {
  session_id: "s1",
  name: "eng:MOX-7",
  role: "engineer",
  card_id: "MOX-7",
  project: "p",
  machine: "w",
  runtime: "codex",
  handle: "h",
  cwd: "/c/.devd/worktrees/MOX-7",
  status: "gone",
  state: "stopped",
  substate: "unrecorded",
  seq: 1,
  started_at: 1,
  resumed_at: null,
  final_usage_at: null,
  exit_reason: null,
  input_tokens: null,
  cache_read_tokens: null,
  cache_creation_tokens: null,
  output_tokens: null,
  blocks_in_row: 0,
  idle_since: null,
  auto_resumes: 0,
  nudges_in_attempt: 0,
  stopping_since: null,
  unreachable_error: null,
  power_state: null,
  last_activity_at: null,
  liveness: null,
  unreachable_since: null,
  unreachable_from: null,
  launch_runner: "codex",
};
const start = (config: Config, model: string) => {
  const choice = spawnChoice({ model }, config);
  if (!choice.ok) throw new Error(choice.error);
  return engineerStart({ role: "engineer", card }, config, store(), choice.value);
};

test("HQ refuses a Codex Engineer for a setting only the worker would otherwise see, naming it", () => {
  const cases: [object, string][] = [
    [{ sessions: { engineer: { denied_tools: ["WebFetch"] } } }, "sessions.engineer.denied_tools"],
    [{ effort: { engineer: "high" } }, "effort.engineer"],
  ];
  for (const [extra, name] of cases) {
    const res = start(cfg(extra), "cx");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain(name);
  }
  // The same settings leave a Claude Engineer, and a Codex Engineer without them, alone.
  expect(start(cfg({ sessions: { engineer: { denied_tools: ["WebFetch"] } } }), "sonnet").ok).toBe(
    true,
  );
  expect(start(cfg({}), "cx").ok).toBe(true);
  expect(
    start(
      cfg({
        sessions: {
          engineer: {
            context_tokens: 300000,
            autocompact_percent: 80,
          },
        },
      }),
      "cx",
    ).ok,
  ).toBe(true);
});

test("Codex context rejects an auto-compact threshold at or above the window", () => {
  for (const autocompact_tokens of [250000, 250001]) {
    expect(() =>
      cfg({ sessions: { engineer: { codex: { context_tokens: 250000, autocompact_tokens } } } }),
    ).toThrow("autocompact_tokens must be less than context_tokens");
  }
});

test("a verifier or a tester is exempt on start and on every resume path, an ordinary Engineer is not", () => {
  const config = cfg({
    verifier_model: "cx",
    sessions: { engineer: { denied_tools: ["WebFetch"] } },
  });
  // Start: the verifier keeps the launch of verifier_model whatever the Engineer settings are.
  const verifier = engineerStart({ role: "engineer", card }, config, store(), { verifier: true });
  expect(verifier.ok).toBe(true);
  const tester = engineerStart({ role: "engineer", card, tester: true }, config, store(), {
    model: "gpt-6",
    launch: { runner: "codex", provider: "openai" },
  });
  expect(tester.ok).toBe(true);

  // Resume: the one check the command, the tick and a recovery all pass through.
  const row = (extra: Partial<SessionRow>): SessionRow => ({
    ...baseRow,
    ...extra,
  });
  const s = store();
  const deps = { config, store: s };
  expect(launchSettingsRefusal(row({}), deps)).toContain("sessions.engineer.denied_tools");
  expect(launchSettingsRefusal(row({ verifier: true }), deps)).toBeNull();
  expect(launchSettingsRefusal(row({ tester: true }), deps)).toBeNull();
  expect(launchSettingsRefusal(row({ launch_runner: "claude" }), deps)).toBeNull();
  expect(launchSettingsRefusal(row({}), { config: cfg({}), store: s })).toBeNull();
});
