/** `devd init` turns the chief of staff on, on a one-machine install only. */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initCommand } from "../../../src/cli/init.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { acceptBypassMode, isSchedulerText, schedulerDeps } from "../../helpers/init-scheduler.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function init(config: object, seed?: (store: Store) => void) {
  const home = tempDir();
  acceptBypassMode(home);
  const dir = join(home, ".devd");
  mkdirSync(dir, { recursive: true });
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify(config));
  const clock = new FakeClock(1_000);
  if (seed !== undefined) {
    const opened = Store.openIn(dir, undefined, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    seed(opened.value);
    opened.value.close();
  }
  let out = "";
  const base = depsFor(
    { home, clock, env: { PATH: "/opt/bin:/usr/bin" } },
    (t) => {
      out += isSchedulerText(t) ? "" : t;
    },
    () => {},
  );
  const code = await initCommand([], {
    ...base,
    ...schedulerDeps(),
    initRunner: {
      os: "linux",
      has: () => true,
      claudeLoggedIn: async () => true,
      run: async () => ({ code: 0, stdout: "x\n" }),
    },
  });
  const read = () => JSON.parse(readFileSync(configPath, "utf8"));
  return { code, out, read, dir, clock };
}

test("a standalone config with no operator key gets operator.enabled true and a line about off", async () => {
  const r = await init({ projects: {} });
  expect(r.code).toBe(0);
  expect(r.read().operator).toEqual({ enabled: true });
  expect(r.out).toContain("devd operator off");
});

test("an explicit operator.enabled false stays false", async () => {
  const r = await init({ projects: {}, operator: { enabled: false } });
  expect(r.code).toBe(0);
  expect(r.read().operator).toEqual({ enabled: false });
  expect(r.out).not.toContain("devd operator off");
});

test("a config with hq gets no operator key and no message moves", async () => {
  const r = await init({ projects: {}, hq: { host: "h", user: "u", key: "/k" } }, (s) => {
    s.addDevdMessage({ kind: "bun-pin-drift", type: "message", from: "tick", to: "em", text: "n" });
  });
  expect(r.code).toBe(0);
  expect(r.read().operator).toBeUndefined();
  const store = Store.openIn(r.dir, undefined, r.clock);
  if (!store.ok) throw new Error("store");
  expect(store.value.getMessage(1)?.to_addr).toBe("em");
  store.value.close();
  expect(r.out).not.toContain("devd operator off");
});

test("a standalone init moves only the machine message to ops", async () => {
  const r = await init({ projects: {} }, (s) => {
    const machine = s.addDevdMessage({
      kind: "bun-pin-drift",
      type: "message",
      from: "tick",
      to: "em",
      text: "machine",
    });
    const decision = s.addDevdMessage({
      kind: "owner-decisions-open",
      type: "message",
      from: "tick",
      to: "em",
      text: "decide",
    });
    const clear = s.addDevdMessage({
      kind: "bun-pin-drift",
      type: "message",
      from: "tick",
      to: "em",
      text: "clear me",
    });
    s.appendEvent("owner.push-class", { message: clear, owner_must_clear: true });
    expect([machine, decision, clear]).toEqual([1, 2, 3]);
  });
  expect(r.code).toBe(0);
  const store = Store.openIn(r.dir, undefined, r.clock);
  if (!store.ok) throw new Error("store");
  expect([1, 2, 3].map((id) => store.value.getMessage(id)?.to_addr)).toEqual(["ops", "em", "em"]);
  store.value.close();
});

test("an install with no store file makes none", async () => {
  const r = await init({ projects: {} });
  expect(existsSync(join(r.dir, "devd.db"))).toBe(false);
});
