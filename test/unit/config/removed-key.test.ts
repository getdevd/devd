import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import * as machine from "../../../src/cli/machine.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MACHINES = {
  hq: { slots: 3 },
  w1: { slots: 2, ssh: { host: "w1.net", user: "dev", key: "/k" } },
};

/** `devd machine sync 9.9.9` on a home whose config.json is `config`; each machine runs 9.9.9. */
async function sync(config: object) {
  const home = tempDir();
  const devd = join(home, ".devd");
  mkdirSync(devd);
  writeFileSync(join(devd, "config.json"), JSON.stringify(config));
  const transport: Transport = {
    async exec(_machine, argv) {
      return argv[0] === "sh" ? ran(0) : ran(0, "9.9.9\n");
    },
  };
  let out = "";
  let errText = "";
  const never = (what: string) => () => {
    throw new Error(`no ${what}`);
  };
  const clock = new FakeClock(1_000);
  const deps: CliDeps = {
    clock,
    env: { HOME: home, PATH: "/usr/bin" },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      errText += t;
    },
    which: () => null,
    tracker: never("tracker"),
    reviewer: never("reviewer"),
    verifyResults: never("verify results"),
    runner: never("runner"),
    codeHost: never("code host"),
    git: never("git"),
    readStdin: async () => "",
    version: "7.7.7",
    transport,
  };
  const code = await machine.machineCommand(["sync", "9.9.9"], deps);
  const store = Store.open(join(devd, "devd.db"), clock);
  const events = store.ok ? store.value.eventsOfKind("machine.sync") : [];
  if (store.ok) store.value.close();
  return { code, out, err: errText, events };
}

/** The loaded config of `withKey` is exactly `expected`, and one warning names `key`. */
function loadsAs(withKey: object, expected: object, key: string) {
  const dir = tempDir();
  writeFileSync(join(dir, "a.json"), JSON.stringify(withKey));
  expect(typeof Reflect.get(machine, "loadConfigWarn")).toBe("function");
  const warned = machine.loadConfigWarn(join(dir, "a.json"));
  expect(warned.ok).toBe(true);
  if (!warned.ok) return;
  expect(warned.value.config).toEqual(expected);
  expect(warned.value.warnings).toHaveLength(1);
  expect(warned.value.warnings[0]).toContain(key);
}

const warnings = (err: string, key: string) =>
  err.split("\n").filter((l) => l.includes("warning") && l.includes(key));

test("a removed key warns once and the sync completes with the other values unchanged", async () => {
  const r = await sync({ machines: MACHINES, tick: { error_limit: 5 } });
  expect(r.code).toBe(0);
  expect(warnings(r.err, "tick.error_limit")).toHaveLength(1);
  expect(r.out).toBe("hq: ok 9.9.9\nw1: ok 9.9.9\n");
  expect(r.events).toHaveLength(1);
  loadsAs(
    { machines: MACHINES, memory_low_percent: 7, tick: { error_limit: 5, step_error_limit: 4 } },
    {
      machines: {
        hq: { slots: 3 },
        w1: { slots: 2, ssh: { host: "w1.net", user: "dev", key: "/k" } },
      },
      memory_low_percent: 7,
      tick: { step_error_limit: 4 },
    },
    "tick.error_limit",
  );
});

test("an unrelated unknown key also warns once, naming that key", async () => {
  const r = await sync({ machines: MACHINES, tick: { not_a_real_key_xyz: 1 } });
  expect(r.code).toBe(0);
  expect(warnings(r.err, "tick.not_a_real_key_xyz")).toHaveLength(1);
  expect(r.out).toBe("hq: ok 9.9.9\nw1: ok 9.9.9\n");
  loadsAs(
    { machines: MACHINES, tick: { not_a_real_key_xyz: 1 } },
    {
      machines: {
        hq: { slots: 3 },
        w1: { slots: 2, ssh: { host: "w1.net", user: "dev", key: "/k" } },
      },
      memory_low_percent: 10,
      tick: {},
    },
    "tick.not_a_real_key_xyz",
  );
});

test("a wrong value is still an error", async () => {
  const r = await sync({ tick: { step_error_limit: "x" } });
  expect(r.code).not.toBe(0);
  expect(r.out).toBe("");
});
