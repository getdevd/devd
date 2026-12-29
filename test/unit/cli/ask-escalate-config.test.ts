import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";

const clock = new FakeClock(1_700_000_000_000);
const set = (home: string, value: string) =>
  run(["config", "set", "ask.escalate_minutes.em", value], {
    home,
    clock,
    env: { DEVD_ROLE: "tl" },
  });

/** Loaded inside the tests, so a base without the function fails by assertion, not at load. */
async function minutesOf() {
  const mod = await import("../../../src/core/config.ts").catch(() => null);
  expect(mod?.askEscalateMinutes).toBeDefined();
  if (mod === null) throw new Error("src/core/config.ts is missing");
  return mod.askEscalateMinutes;
}

function configOf(home: string) {
  const loaded = loadConfig(join(home, ".devd", "config.json"));
  if (!loaded.ok) throw new Error("config");
  return loaded.value;
}

test("each escalation wait defaults to 30 minutes", async () => {
  const minutes = await minutesOf();
  const config = configOf(homeWith({}));
  expect(minutes(config, "tl")).toBe(30);
  expect(minutes(config, "em")).toBe(30);
  expect(minutes(config, "lead")).toBe(30);
});

test("devd config set changes one level and refuses a value that is not a positive integer", async () => {
  const home = homeWith({});
  for (const bad of ["0", "1.5", "abc"]) {
    const r = await set(home, bad);
    expect(r.code).toBe(2);
    expect(r.err).toContain("ask.escalate_minutes.em");
  }
  expect((await set(home, "10")).code).toBe(0);
  const minutes = await minutesOf();
  const config = configOf(home);
  expect(minutes(config, "em")).toBe(10);
  expect(minutes(config, "tl")).toBe(30);
});
