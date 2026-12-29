import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const machine = (name: string) => ({
  slots: 1,
  ssh: { host: `${name}.net`, user: "dev", key: "/k" },
});

function rig(syncMachines: string[]) {
  const home = tempDir();
  const devd = join(home, ".devd");
  mkdirSync(devd);
  const path = join(devd, "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      claude_model: "m",
      machines: { "vm-b": machine("vm-b"), "vm-a": machine("vm-a") },
      release: { sync_machines: syncMachines },
    }),
  );
  let out = "";
  let err = "";
  const never = (what: string) => () => {
    throw new Error(`no ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000_000),
    env: { HOME: home, PATH: "/usr/bin" },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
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
    transport: {
      async exec() {
        throw new Error("remove must not run a command on a machine");
      },
    },
    providers: never("provider"),
    exec: never("process"),
  };
  const remove = async (alias: string) => {
    const mod = await import("../../../src/cli/machine.ts").catch(() => null);
    expect(mod?.machineCommand).toBeDefined();
    const code = await (mod?.machineCommand ?? (async () => -1))(["remove", alias], deps);
    return { code, out, err };
  };
  return { path, remove, read: () => JSON.parse(readFileSync(path, "utf8")) };
}

describe("devd machine remove and release.sync_machines", () => {
  test("a listed machine is dropped from machines and the list", async () => {
    const r = rig(["hq", "vm-b", "vm-a"]);
    const res = await r.remove("vm-b");
    expect(res.code).toBe(0);
    const cfg = r.read();
    expect(Object.keys(cfg.machines)).toEqual(["vm-a"]);
    expect(cfg.release.sync_machines).toEqual(["hq", "vm-a"]);
    expect(res.out).toContain("dropped vm-b from release.sync_machines\n");
  });

  test("a machine not in the list leaves the list unchanged", async () => {
    const r = rig(["hq"]);
    const res = await r.remove("vm-a");
    expect(res.code).toBe(0);
    expect(r.read().release.sync_machines).toEqual(["hq"]);
    expect(res.out).not.toContain("dropped");
  });

  test("remove hq is refused and the config bytes stay", async () => {
    const r = rig(["hq", "vm-b"]);
    const before = readFileSync(r.path);
    const res = await r.remove("hq");
    expect(res.code).not.toBe(0);
    expect(res.err).toContain(`"hq" is this machine`);
    expect(res.out).toBe("");
    expect(readFileSync(r.path).equals(before)).toBe(true);
  });
});
