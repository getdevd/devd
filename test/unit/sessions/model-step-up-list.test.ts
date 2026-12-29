/** The step-up list comes from `models.step_up`; no model name is special in code. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type Config, loadConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = LinearId.parse("MOX-1");
const DEFAULT = ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"];

/** Loaded inside the tests, so a base without the code fails by assertion. */
async function modules() {
  const cfg = await import("../../../src/core/config.ts");
  const start = await import("../../../src/sessions/start-model.ts");
  expect(cfg.DEFAULT_STEP_UP).toBeDefined();
  expect(start.chooseStartModel).toBeDefined();
  return { cfg, start };
}

function configFile(raw: Record<string, unknown>): Config {
  const path = join(tempDir("devd-step-up-"), "config.json");
  writeFileSync(path, JSON.stringify(raw));
  const res = loadConfig(path);
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error("the config did not load");
  return res.value;
}

function storeWithFailedRun(model: string): Store {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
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
  store.recordSessionExit("s1", "blocked");
  return store;
}

async function restartOf(config: Config, from: string): Promise<string> {
  const { start } = await modules();
  const res = start.chooseStartModel(config, storeWithFailedRun(from), CARD);
  if (!res.ok) throw new Error(res.refusal);
  return res.model;
}

describe("models.step_up", () => {
  test("defaults to the current list and reads a set list back", async () => {
    const { cfg } = await modules();
    expect([...cfg.DEFAULT_STEP_UP]).toEqual(DEFAULT);
    expect(configFile({ claude_model: "m" }).models?.step_up).toBeUndefined();
    const set = configFile({ claude_model: "m", models: { step_up: ["a/one", "b/two"] } });
    expect(set.models?.step_up).toEqual(["a/one", "b/two"]);
  });

  test("a failed run steps up within the list and stays on the last model", async () => {
    const config = configFile({ claude_model: "m", models: { step_up: ["a", "b", "c"] } });
    expect(await restartOf(config, "a")).toBe("b");
    expect(await restartOf(config, "c")).toBe("c");
    expect(await restartOf(config, "unlisted")).toBe("unlisted");
  });

  test("a long list is followed to its last model before the escalation cap applies", async () => {
    const { start } = await modules();
    const config = configFile({
      claude_model: "m",
      models: { step_up: ["a", "b", "c", "d", "e"] },
    });
    const clock = new FakeClock(1_000);
    const opened = Store.open(join(tempDir(), "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const names = ["a", "b", "c", "d"];
    for (const [i, model] of names.entries()) {
      store.insertSession({
        session_id: `s${i}`,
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
      store.recordSessionExit(`s${i}`, "blocked");
      clock.advance(10);
    }
    const res = start.chooseStartModel(config, store, CARD);
    expect(res.ok && res.model).toBe("e");
  });

  test("a list without opus never reaches opus", async () => {
    const config = configFile({
      claude_model: "m",
      models: { step_up: ["claude-haiku-5-5", "claude-sonnet-5-5"] },
    });
    expect(await restartOf(config, "claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
  });

  test("the config check refuses a bad list and accepts any vendor name", () => {
    const load = (step_up: unknown) =>
      loadConfig(
        (() => {
          const path = join(tempDir("devd-step-up-"), "config.json");
          writeFileSync(path, JSON.stringify({ claude_model: "m", models: { step_up } }));
          return path;
        })(),
      );
    expect(load(["a", ""]).ok).toBe(false);
    expect(load(["a", "a"]).ok).toBe(false);
    expect(load([]).ok).toBe(false);
    expect(load(["gpt-6.1-sol", "vendor/model"]).ok).toBe(true);
  });

  test("the real loader and the real escalation use the configured list", async () => {
    const set = configFile({ claude_model: "m", models: { step_up: ["a/one", "b/two"] } });
    expect(await restartOf(set, "a/one")).toBe("b/two");
    const unset = configFile({ claude_model: "m" });
    expect(await restartOf(unset, "claude-haiku-5-5")).toBe("claude-sonnet-5-5");
    expect(await restartOf(unset, "a/one")).toBe("a/one");
  });

  test("the step-up path holds no test for a vendor or model name", () => {
    const start = readFileSync("src/sessions/start-model.ts", "utf8");
    const config = readFileSync("src/core/config.ts", "utf8");
    const fn = config.slice(config.indexOf("export function modelAbove"));
    const body = fn.slice(0, fn.indexOf("\n}\n"));
    for (const text of [start, body]) {
      const code = text.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, "");
      expect(code).not.toMatch(/["'`](claude-|opus|sonnet|haiku)/i);
      expect(code).not.toMatch(/\.(startsWith|includes|match)\(/);
    }
  });
});

describe("devd config set models keys", () => {
  const w = () => {
    const home = homeWith({ projects: { devd: { repo: tempDir() } } });
    mkdirSync(join(home, ".devd", "locks"), { recursive: true });
    return home;
  };
  const set = (home: string, key: string, value: string) =>
    run(["config", "set", key, value], {
      home,
      clock: new FakeClock(1_700_000_000_000),
      env: { DEVD_ROLE: "tl" },
    });

  const written = (home: string): Record<string, unknown> =>
    JSON.parse(readFileSync(join(home, ".devd", "config.json"), "utf8"));

  test("writes models.step_up as a list, from JSON or a comma list", async () => {
    for (const value of ['["a/one","b/two"]', "a/one,b/two"]) {
      const home = w();
      const r = await set(home, "models.step_up", value);
      expect(r.code).toBe(0);
      expect(written(home).models).toEqual({ step_up: ["a/one", "b/two"] });
    }
  });

  test("writes models.engineer and each type and size key, and reads each back", async () => {
    const whole = w();
    expect((await set(whole, "models.engineer", "a/one")).code).toBe(0);
    expect(written(whole).models).toEqual({ engineer: "a/one" });
    const keys = ["default"];
    for (const t of ["doc", "config", "bug", "feature"])
      keys.push(t, `${t}.small`, `${t}.medium`, `${t}.large`);
    for (const k of keys) {
      const home = w();
      const r = await set(home, `models.engineer.${k}`, "vendor/model");
      expect(r.code).toBe(0);
      const parts = ["models", "engineer", ...k.split(".")];
      let at: unknown = written(home);
      for (const part of parts)
        at = typeof at === "object" && at !== null ? Reflect.get(at, part) : undefined;
      expect(at).toBe("vendor/model");
    }
  });

  test("refuses another model key and a bad list, and writes nothing", async () => {
    const home = w();
    const bad = await set(home, "models.tl", "x");
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain("not a key devd config set may change");
    expect((await set(home, "models.step_up", "a,a")).code).not.toBe(0);
    expect(written(home).models).toBeUndefined();
  });
});
