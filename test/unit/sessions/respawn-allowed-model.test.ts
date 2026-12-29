/** A respawn or resume keeps an earlier launch model only when the config allows it. */
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type Config, loadConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = LinearId.parse("MOX-1");
const HAIKU = "claude-haiku-5-5";
const SONNET = "claude-sonnet-5-5";
const OPUS = "claude-opus-5-5";

function configOf(models: Record<string, unknown>): Config {
  const path = join(tempDir("devd-allowed-"), "config.json");
  writeFileSync(path, JSON.stringify({ claude_model: HAIKU, models }));
  const res = loadConfig(path);
  if (!res.ok) throw new Error("the config did not load");
  return res.value;
}

function storeWithBlockedRun(model: string): Store {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
    session_id: "s1",
    name: `eng:${CARD}`,
    role: "engineer",
    card_id: CARD,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/x",
    status: "running",
    started_at: clock.now(),
    launch_model: model,
  });
  clock.advance(10);
  opened.value.recordSessionExit("s1", "blocked");
  return opened.value;
}

async function respawnModel(config: Config, last: string): Promise<string> {
  const start = await import("../../../src/sessions/start-model.ts");
  expect(start.chooseStartModel).toBeDefined();
  const res = start.chooseStartModel(config, storeWithBlockedRun(last), CARD);
  if (!res.ok) throw new Error(res.refusal);
  return res.model;
}

async function resumeModel(config: Config, last: string): Promise<string | undefined> {
  const life = await import("../../../src/sessions/lifecycle.ts");
  expect(life.launchTargetOf).toBeDefined();
  const store = storeWithBlockedRun(last);
  const row = store.getSession("s1");
  if (row === null) throw new Error("no row");
  const target = life.launchTargetOf(row, config);
  return target?.role === "engineer" ? target.model : undefined;
}

const LIST = { step_up: [HAIKU, SONNET], engineer: { default: SONNET } };

describe("a launch model the config does not allow", () => {
  test("a respawn falls back to models.engineer.default", async () => {
    expect(await respawnModel(configOf(LIST), OPUS)).toBe(SONNET);
  });

  test("the fallback is not stepped up", async () => {
    const config = configOf({ step_up: [HAIKU, SONNET], engineer: { default: HAIKU } });
    expect(await respawnModel(config, OPUS)).toBe(HAIKU);
  });

  test("a resume falls back to models.engineer.default", async () => {
    expect(await resumeModel(configOf(LIST), OPUS)).toBe(SONNET);
  });

  test("a model in the step-up list is kept", async () => {
    const config = configOf({ step_up: [HAIKU, SONNET], engineer: { default: HAIKU } });
    expect(await resumeModel(config, SONNET)).toBe(SONNET);
    expect(await respawnModel(config, SONNET)).toBe(SONNET);
  });

  test("a model another setting names is kept", async () => {
    const config = configOf({
      step_up: [HAIKU],
      engineer: { default: HAIKU, feature: { large: SONNET } },
    });
    expect(await resumeModel(config, SONNET)).toBe(SONNET);
    expect(await respawnModel(config, SONNET)).toBe(SONNET);
  });

  test("the default model is kept when step_up omits it", async () => {
    const config = configOf({ step_up: [HAIKU], engineer: { default: SONNET } });
    expect(await resumeModel(config, SONNET)).toBe(SONNET);
    expect(await respawnModel(config, SONNET)).toBe(SONNET);
  });
});

describe("the allowed-model path", () => {
  test("no code of it tests a model name", () => {
    const read = (p: string) => readFileSync(join(import.meta.dir, "../../../src", p), "utf8");
    const config = read("core/config.ts");
    const from = config.indexOf("export function engineerDefaultModel");
    const to = config.indexOf("/** The model name of `startModelRef`");
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const lifecycle = read("sessions/lifecycle.ts");
    const target = lifecycle.slice(
      lifecycle.indexOf("export function launchTargetOf"),
      lifecycle.indexOf("/** Runs writes at once"),
    );
    const start = read("sessions/start-model.ts");
    const choose = start.slice(
      start.indexOf("export function chooseStartModel"),
      start.indexOf("function chooseTiered"),
    );
    const literal = /["'`][^"'`\n]*(claude|opus|sonnet|haiku)/i;
    for (const code of [config.slice(from, to), target, choose])
      expect(
        code
          .split("\n")
          .filter((l) => !l.trim().startsWith("*") && !l.includes("refusal:") && literal.test(l)),
      ).toEqual([]);
  });
});

test("a policy-bound Claude session retains its model after the coordinator removes the alias", async () => {
  const { launchTargetOf, resumeSession } = await import("../../../src/sessions/lifecycle.ts");
  const { issueLeadPolicy } = await import("../../../src/core/lead-policy.ts");
  const { Config } = await import("../../../src/core/config.ts");
  const clock = new FakeClock(1);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  try {
    issueLeadPolicy(
      Config.parse({
        model_registry: [
          { alias: "sonnet", provider: "anthropic", model: SONNET },
          { alias: "opus", provider: "anthropic", model: OPUS },
        ],
        projects: {
          p: {
            repo: tempDir(),
            lead_policy: { engineer: "opus", verifier: "sonnet", reviewers: { default: ["opus"] } },
          },
        },
      }),
      store,
      "p",
      CARD,
    );
    const config = configOf({ engineer: { default: HAIKU } });
    const seed = storeWithBlockedRun(OPUS);
    const row = seed.getSession("s1");
    seed.close();
    if (row === null) throw new Error("no row");
    const target = launchTargetOf(
      { ...row, launch_runner: "claude", launch_provider: "anthropic" },
      config,
      store,
    );
    expect(target?.role === "engineer" && target.model).toBe(OPUS);
    store.insertSession({
      session_id: row.session_id,
      name: row.name,
      role: "engineer",
      card_id: CARD,
      project: "p",
      machine: row.machine,
      runtime: row.runtime,
      handle: row.handle,
      cwd: row.cwd,
      started_at: row.started_at,
      status: "running",
      launch_model: OPUS,
      launch_runner: "claude",
      launch_provider: "anthropic",
    });
    store.recordSessionExit(row.session_id, null);
    const runner = new StubRunner();
    const result = await resumeSession(
      { session: row.session_id, message: undefined, env: {}, choice: { model: SONNET } },
      {
        store,
        runner,
        runnerFor: () => runner,
        clock,
        config: configOf(LIST),
        machines: {},
        lockDir: join(tempDir(), "locks"),
        rolesDir: tempDir(),
      },
    );
    expect(result).toEqual({
      ok: false,
      error: {
        kind: "refused",
        reason: "A policy-bound resume must keep the model recorded at launch",
      },
    });
    expect(runner.resumes).toEqual([]);
    expect(store.getSession(row.session_id)?.launch_model).toBe(OPUS);
  } finally {
    store.close();
  }
});
