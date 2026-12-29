import { describe, expect, test } from "bun:test";
import * as unit from "../../../src/tick/groom-unit.ts";
import { groomRig } from "../../helpers/groom-rig.ts";

const QUERY_TIMEOUT = 10_000;
type Call = { cmd: readonly string[]; options: Record<string, unknown> };

/** The systemd form over a fake `runSync` that records each call and answers with `answer`. */
function systemd(answer: (cmd: readonly string[]) => { exitCode: number | null; stdout: string }) {
  expect(unit.systemdGroomUnits).toBeDefined();
  const calls: Call[] = [];
  const units = unit.systemdGroomUnits((cmd, options) => {
    calls.push({ cmd, options });
    return answer(cmd);
  });
  return { units, calls };
}

describe("the groom on Linux keeps its systemd calls", () => {
  test("launch runs systemd-run with the arguments of the pass, the env and the folder", () => {
    const { units, calls } = systemd(() => ({ exitCode: 0, stdout: "" }));
    const args = ["--user", "--unit", "devd-groom-a", "--collect", "devd", "groom-exec", "/h/g/a"];
    expect(units.launch({ unit: "devd-groom-a", args, env: { A: "1" }, cwd: "/h" })).toBe(true);
    expect(calls).toEqual([
      {
        cmd: ["systemd-run", ...args],
        options: { env: { A: "1" }, cwd: "/h", timeoutMs: QUERY_TIMEOUT },
      },
    ]);
  });

  test("list runs systemctl --user list-units for the groom units", () => {
    const { units, calls } = systemd(() => ({ exitCode: 0, stdout: "a\nb\n" }));
    expect(units.list()).toBe(2);
    expect(calls).toEqual([
      {
        cmd: [
          "systemctl",
          "--user",
          "list-units",
          "devd-groom-*",
          "--state=active,activating,reloading",
          "--plain",
          "--no-legend",
        ],
        options: { timeoutMs: QUERY_TIMEOUT },
      },
    ]);
  });

  test("active runs systemctl --user is-active for the unit", () => {
    const { units, calls } = systemd(() => ({ exitCode: 3, stdout: "inactive\n" }));
    expect(units.active("devd-groom-a")).toBe("dead");
    expect(calls).toEqual([
      {
        cmd: ["systemctl", "--user", "is-active", "devd-groom-a"],
        options: { timeoutMs: QUERY_TIMEOUT },
      },
    ]);
  });

  test("a pass on Linux launches the systemd arguments and no detached form is used", async () => {
    const w = await groomRig({ runUnits: false });
    await w.pass();
    const [launch] = w.units.launches;
    expect(unit.unitsReady(w.units)).toBe(true);
    expect(launch?.args.slice(0, 5)).toEqual([
      "--user",
      "--unit",
      launch?.unit ?? "",
      "--collect",
      "--same-dir",
    ]);
    expect(launch?.args).toContain("--property=RuntimeMaxSec=600");
    expect(launch?.args.slice(-3, -1)).toEqual(["devd", "groom-exec"]);
    expect(unit.realGroomUnits.form).toBeUndefined();
  });
});
