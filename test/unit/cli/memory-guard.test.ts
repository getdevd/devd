import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps, InitRunner } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { initCommand } from "../../../src/cli/init.ts";
import {
  type MemoryGuard,
  type MemoryGuardIo,
  realMemoryGuardIo,
} from "../../../src/cli/memory-guard.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { isSchedulerText, schedulerDeps } from "../../helpers/init-scheduler.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The module is loaded here, so a base without it fails by assertion in each test.
const loaded = await import("../../../src/cli/memory-guard.ts").catch(() => null);
async function memoryGuard(io: MemoryGuardIo, withSlice: boolean): Promise<MemoryGuard> {
  expect(loaded?.memoryGuard).toBeDefined();
  const res = await loaded?.memoryGuard(io, withSlice);
  expect(res).toBeDefined();
  return res ?? { state: "could not check", error: "module missing" };
}

const GIB = 2 ** 30;
const SWAPS_OFF = "Filename\tType\tSize\tUsed\tPriority\n";
const SWAPS_ON = `${SWAPS_OFF}/swapfile\tfile\t8388604\t0\t-2\n`;
const MEMINFO = `MemTotal:       ${16 * 1024 * 1024} kB\nMemAvailable: 1 kB\n`;
const EXPECTED_MAX = String(Math.floor((16 * GIB * 0.6) / 4096) * 4096);
const WORKER_CONFIG = { hq: { host: "hq.invalid", user: "devd", key: "/keys/hq" } };
const CGROUP = "/user.slice/devd-work.slice";

type World = {
  swaps?: string | Error;
  swapfile?: boolean | Error;
  earlyoom?: { code: number | null; stdout: string; stderr?: string };
  apt?: boolean;
  /** The `show` answers by property; a missing property is an empty value. */
  show?: Record<string, string>;
  showFails?: boolean;
  memoryMax?: string | Error;
};

/** A fake machine; the calls it saw are in `ran`. */
function machine(w: World = {}) {
  const ran: string[] = [];
  const io: MemoryGuardIo = {
    pageSize: 4096,
    readText: (path) => {
      if (path === "/proc/swaps") {
        const v = w.swaps ?? SWAPS_ON;
        if (v instanceof Error) throw v;
        return v;
      }
      if (path === "/proc/meminfo") return MEMINFO;
      if (path === `/sys/fs/cgroup${CGROUP}/memory.max`) {
        const v = w.memoryMax ?? EXPECTED_MAX;
        if (v instanceof Error) throw v;
        return `${v}\n`;
      }
      throw new Error(`unexpected read ${path}`);
    },
    exists: (path) => {
      expect(path).toBe("/swapfile");
      const v = w.swapfile ?? false;
      if (v instanceof Error) throw v;
      return v;
    },
    hasCommand: (name) => name === "apt-get" && w.apt !== false,
    run: async (argv) => {
      ran.push(argv.join(" "));
      if (argv[0] === "systemctl" && argv[1] === "is-active")
        return { stdout: "active\n", stderr: "", code: 0, ...w.earlyoom };
      const property = argv.at(-1) ?? "";
      if (w.showFails === true) return { code: 1, stdout: "", stderr: "no bus" };
      const defaults: Record<string, string> = { ControlGroup: CGROUP };
      const value = (w.show ?? defaults)[property] ?? "";
      return { code: 0, stdout: `${property}=${value}\n`, stderr: "" };
    },
  };
  return { io, ran };
}

const INACTIVE = { code: 3, stdout: "inactive\n" };
const SWAP_CREATE = "sudo sh -c 'set -eC; umask 077; : > /swapfile;";
const SWAP_EXISTS = "swap is off and /swapfile exists; check it, then run: sudo swapon /swapfile";
const APT = "sudo apt-get install -y earlyoom && sudo systemctl enable --now earlyoom";
const SLICE = "systemctl --user set-property --runtime devd-work.slice MemoryMax=60%";

describe("memoryGuard", () => {
  test("swap and earlyoom both in place is ok", async () => {
    expect(await memoryGuard(machine().io, false)).toEqual({ state: "ok" });
  });

  test("swap is off when /proc/swaps has only its header; no /swapfile gives the creation command", async () => {
    const res = await memoryGuard(machine({ swaps: SWAPS_OFF }).io, false);
    expect(res.state).toBe("fail");
    if (res.state !== "fail") return;
    expect(res.fixes).toHaveLength(1);
    expect(res.fixes[0]?.part).toBe("swap");
    const fix = res.fixes[0]?.fix ?? "";
    expect(fix.startsWith(SWAP_CREATE)).toBe(true);
    expect(fix).toContain("mkswap /swapfile; swapon /swapfile");
    expect(fix).toContain("/etc/fstab");
  });

  test("swap is off and /swapfile exists: one line that says to check it first", async () => {
    const res = await memoryGuard(machine({ swaps: SWAPS_OFF, swapfile: true }).io, false);
    expect(res).toEqual({ state: "fail", fixes: [{ part: "swap", fix: SWAP_EXISTS }] });
  });

  test("earlyoom that is not active gets the apt fix with apt-get on PATH, else the generic text", async () => {
    const withApt = await memoryGuard(machine({ earlyoom: INACTIVE }).io, false);
    expect(withApt).toEqual({ state: "fail", fixes: [{ part: "earlyoom", fix: APT }] });
    const without = await memoryGuard(machine({ earlyoom: INACTIVE, apt: false }).io, false);
    expect(without.state === "fail" && without.fixes[0]?.fix).toBe(
      "install earlyoom with the system package manager and enable its service",
    );
  });

  test("an unreadable /proc/swaps is could not check with the error and no fix", async () => {
    const res = await memoryGuard(machine({ swaps: new Error("EACCES: denied") }).io, false);
    expect(res.state).toBe("could not check");
    expect(JSON.stringify(res)).toContain("EACCES: denied");
    expect(JSON.stringify(res)).not.toContain("fixes");
  });

  test("an unreadable /swapfile state and a systemctl that did not start both give could not check", async () => {
    const a = await memoryGuard(
      machine({ swaps: SWAPS_OFF, swapfile: new Error("EACCES: lstat") }).io,
      false,
    );
    expect(a.state).toBe("could not check");
    const b = await memoryGuard(machine({ earlyoom: { code: null, stdout: "" } }).io, false);
    expect(b.state).toBe("could not check");
  });

  test("one unreadable part drops the fixes of the others", async () => {
    const res = await memoryGuard(
      machine({ swaps: SWAPS_OFF, earlyoom: { code: null, stdout: "" } }).io,
      false,
    );
    expect(res.state).toBe("could not check");
    expect(JSON.stringify(res)).not.toContain("sudo");
  });

  test("the slice cap that equals 60% of MemTotal rounded to a page is ok; any other value fails with the fix", async () => {
    expect(await memoryGuard(machine().io, true)).toEqual({ state: "ok" });
    const bad = await memoryGuard(machine({ memoryMax: "max" }).io, true);
    expect(bad).toEqual({ state: "fail", fixes: [{ part: "slice cap", fix: SLICE }] });
    const low = await memoryGuard(
      machine({ memoryMax: String(Number(EXPECTED_MAX) / 2) }).io,
      true,
    );
    expect(low.state).toBe("fail");
  });

  test("a cap read from the cgroup that is a page off still counts as set", async () => {
    const near = String(Number(EXPECTED_MAX) - 4096);
    expect(await memoryGuard(machine({ memoryMax: near }).io, true)).toEqual({ state: "ok" });
  });

  test("a slice that is not active but has the right unit value is could not check; a wrong value is a fail", async () => {
    const inactive = await memoryGuard(
      machine({ show: { ControlGroup: "", MemoryMax: EXPECTED_MAX } }).io,
      true,
    );
    expect(inactive.state).toBe("could not check");
    expect(JSON.stringify(inactive)).toContain("not active");
    const wrong = await memoryGuard(
      machine({ show: { ControlGroup: "", MemoryMax: "infinity" } }).io,
      true,
    );
    expect(wrong.state).toBe("fail");
  });

  test("a missing memory.max file fails; a failed systemctl show is could not check", async () => {
    const gone = await memoryGuard(
      machine({ memoryMax: Object.assign(new Error("gone"), { code: "ENOENT" }) }).io,
      true,
    );
    expect(gone.state).toBe("fail");
    const noBus = await memoryGuard(machine({ showFails: true }).io, true);
    expect(noBus.state).toBe("could not check");
  });

  test("without the slice part, the cgroup is not read", async () => {
    const m = machine({ memoryMax: "max" });
    expect(await memoryGuard(m.io, false)).toEqual({ state: "ok" });
    expect(m.ran.some((r) => r.includes("--user"))).toBe(false);
  });
});

function initRun(opts: { os?: "linux" | "darwin"; guard?: MemoryGuardIo | null; hq?: boolean }) {
  const runner: InitRunner = {
    os: opts.os ?? "linux",
    has: () => true,
    claudeLoggedIn: async () => true,
    run: async (argv) =>
      argv[0] === "gh" && argv[1] === "api"
        ? { code: 0, stdout: '{"permissions":{"push":true}}' }
        : { code: 0, stdout: "x" },
  };
  const home = tempDir();
  if (opts.hq === true) {
    mkdirSync(join(home, ".devd"), { recursive: true });
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(WORKER_CONFIG));
  }
  let out = "";
  const base = depsFor(
    { home, clock: new FakeClock(1_000), env: { PATH: "/opt/bin:/usr/bin" } },
    (t) => (out += isSchedulerText(t) ? "" : t),
    () => {},
  );
  const deps: CliDeps = {
    ...base,
    ...schedulerDeps([], null),
    initRunner: runner,
    ...(opts.guard === null || opts.guard === undefined ? {} : { memoryGuard: opts.guard }),
  };
  return { out: () => out, go: () => initCommand([], deps) };
}

describe("devd init memory guard lines", () => {
  test("a Linux HQ with no swap and no earlyoom prints each fix and keeps the exit code", async () => {
    const ok = initRun({ guard: machine().io });
    const okCode = await ok.go();
    const bad = initRun({ guard: machine({ swaps: SWAPS_OFF, earlyoom: INACTIVE }).io });
    const badCode = await bad.go();
    expect(badCode).toBe(okCode);
    const lines = bad.out().split("\n");
    expect(lines.some((l) => l.startsWith(`memory guard (swap): ${SWAP_CREATE}`))).toBe(true);
    expect(lines).toContain(`memory guard (earlyoom): ${APT}`);
    expect(ok.out()).not.toContain("memory guard");
    expect(bad.out()).not.toContain("slice");
  });

  type Case = [string, World, (out: string) => void];
  const CASES: Case[] = [
    [
      "swap fix only",
      { swaps: SWAPS_OFF },
      (o) => {
        expect(o).toContain(`memory guard (swap): ${SWAP_CREATE}`);
        expect(o).not.toContain("memory guard (earlyoom)");
      },
    ],
    [
      "earlyoom fix only",
      { earlyoom: INACTIVE },
      (o) => {
        expect(o).toContain(`memory guard (earlyoom): ${APT}`);
        expect(o).not.toContain("memory guard (swap)");
      },
    ],
    [
      "both fixes",
      { swaps: SWAPS_OFF, earlyoom: INACTIVE },
      (o) => {
        expect(o).toContain(`memory guard (swap): ${SWAP_CREATE}`);
        expect(o).toContain(`memory guard (earlyoom): ${APT}`);
      },
    ],
    ["neither", {}, (o) => expect(o).not.toContain("memory guard")],
    [
      "swapon only when /swapfile exists",
      { swaps: SWAPS_OFF, swapfile: true },
      (o) => {
        expect(o).toContain(`memory guard (swap): ${SWAP_EXISTS}`);
        expect(o).not.toContain(SWAP_CREATE);
      },
    ],
    [
      "the non-apt text when apt-get is missing",
      { earlyoom: INACTIVE, apt: false },
      (o) => {
        expect(o).toContain(
          "memory guard (earlyoom): install earlyoom with the system package manager and enable its service",
        );
        expect(o).not.toContain("apt-get");
      },
    ],
    [
      "could not check when /proc/swaps is unreadable",
      { swaps: new Error("EACCES: denied") },
      (o) => {
        expect(o).toContain("memory guard: could not check:");
        expect(o).not.toContain("sudo");
      },
    ],
    [
      "could not check when systemctl is-active cannot connect",
      { earlyoom: { code: 1, stdout: "", stderr: "Failed to connect to bus: No such file" } },
      (o) => {
        expect(o).toContain(
          "memory guard: could not check: earlyoom: systemctl is-active earlyoom: Failed to connect",
        );
        expect(o).toContain("memory guard: could not check:");
        expect(o).not.toContain("sudo");
        expect(o).not.toContain("memory guard (");
      },
    ],
  ];

  test.each(CASES)("%s: the printed lines and the same exit code", async (_name, world, check) => {
    const healthy = initRun({ guard: machine().io });
    const healthyCode = await healthy.go();
    const r = initRun({ guard: machine(world).io });
    expect(await r.go()).toBe(healthyCode);
    check(r.out());
  });

  test("a broken /swapfile symlink gives the swapon-only text and the same exit code", async () => {
    const dir = tempDir();
    const link = join(dir, "swapfile");
    symlinkSync(join(dir, "nowhere"), link);
    const real = realMemoryGuardIo({ clock: new FakeClock(1), env: {}, which: () => null });
    expect(real.exists(link)).toBe(true);
    expect(real.exists(join(dir, "absent"))).toBe(false);
    const io: MemoryGuardIo = {
      ...machine({ swaps: SWAPS_OFF }).io,
      exists: () => real.exists(link),
    };
    const healthyCode = await initRun({ guard: machine().io }).go();
    const r = initRun({ guard: io });
    expect(await r.go()).toBe(healthyCode);
    expect(r.out()).toContain(`memory guard (swap): ${SWAP_EXISTS}`);
    expect(r.out()).not.toContain(SWAP_CREATE);
  });

  test("an unreadable state prints could not check with the error and no fix", async () => {
    const r = initRun({ guard: machine({ swaps: new Error("EACCES: denied") }).io });
    await r.go();
    expect(r.out()).toContain("memory guard: could not check:");
    expect(r.out()).toContain("EACCES: denied");
    expect(r.out()).not.toContain("sudo");
  });

  test("nothing on darwin and nothing on a worker with hq set", async () => {
    const guard = machine({ swaps: SWAPS_OFF, earlyoom: INACTIVE }).io;
    const healthyCode = await initRun({ guard: machine().io }).go();
    const mac = initRun({ os: "darwin", guard });
    expect(await mac.go()).toBe(healthyCode);
    expect(mac.out()).not.toContain("memory guard");
    const worker = initRun({ guard, hq: true });
    expect(await worker.go()).toBe(healthyCode);
    expect(worker.out()).not.toContain("memory guard");
  });
});

/** `devd doctor --json` on a fake machine; `platform` and `hq` as the machine and its config have them. */
async function doctor(opts: { guard: MemoryGuardIo; platform?: string; hq?: boolean }) {
  const home = tempDir();
  const project = tempDir();
  mkdirSync(join(home, ".devd"));
  mkdirSync(join(project, ".claude"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify(opts.hq === true ? WORKER_CONFIG : {}),
  );
  const run = async (args: string[]) => {
    let out = "";
    const never = (what: string) => () => {
      throw new Error(`no ${what}`);
    };
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, PATH: "/usr/bin" },
      cwd: project,
      out: (t) => {
        out += t;
      },
      err: () => {},
      which: (c) => (c === "devd" ? "/usr/bin/devd" : whichAll(c)),
      tracker: never("tracker"),
      reviewer: never("reviewer"),
      verifyResults: never("verify results"),
      runner: never("runner"),
      codeHost: never("code host"),
      git: never("git"),
      readStdin: async () => "",
      probe: fakeProbe({ platform: opts.platform === "darwin" ? "darwin" : "linux" }),
      version: TEST_VERSION,
      memoryGuard: opts.guard,
      exec: async () => {
        if (opts.hq !== true) throw new Error("doctor started a process");
        return ok({
          pid: 1,
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: "",
          stderr: "",
          truncated: false,
          durationMs: 1,
        });
      },
    };
    const code = await doctorCommand(args, deps);
    return { code, out };
  };
  const json = await run(["--json"]);
  const text = await run([]);
  return { code: json.code, report: JSON.parse(json.out), text: text.out };
}

describe("devd doctor memory_guard", () => {
  test("a guard in place reports ok and prints one ok line", async () => {
    const r = await doctor({ guard: machine().io });
    expect(r.report.memory_guard).toBe("ok");
    expect(r.report.memory_guard_detail).toBeUndefined();
    expect(r.text).toContain("memory_guard: ok");
  });

  test("a wrong slice cap, no swap and no earlyoom report fail with each fix, and the exit code stays", async () => {
    const good = await doctor({ guard: machine().io });
    const r = await doctor({
      guard: machine({ memoryMax: "max", swaps: SWAPS_OFF, earlyoom: INACTIVE }).io,
    });
    expect(r.report.memory_guard).toBe("fail");
    expect(r.report.memory_guard_detail).toContain(SLICE);
    expect(r.report.memory_guard_detail).toContain(APT);
    expect(r.report.memory_guard_detail).toContain("swap:");
    expect(r.code).toBe(good.code);
    expect(r.report.ok).toBe(good.report.ok);
    expect(r.text).toContain("memory_guard: fail");
  });

  test("an unreadable state reports could not check with the error", async () => {
    const r = await doctor({ guard: machine({ showFails: true }).io });
    expect(r.report.memory_guard).toBe("could not check");
    expect(r.report.memory_guard_detail).toContain("no bus");
  });

  type Case = [string, World, string[]];
  const CASES: Case[] = [
    ["swap only missing", { swaps: SWAPS_OFF }, ["swap:", SWAP_CREATE]],
    ["earlyoom only missing", { earlyoom: INACTIVE }, [APT]],
    ["both missing", { swaps: SWAPS_OFF, earlyoom: INACTIVE }, [SWAP_CREATE, APT]],
    ["a cap of infinity", { memoryMax: "max" }, [SLICE]],
    [
      "a wrong finite cap of 80%",
      { memoryMax: String(Math.floor((16 * GIB * 0.8) / 4096) * 4096) },
      [SLICE],
    ],
    [
      "an active slice with no memory.max file",
      { memoryMax: Object.assign(new Error("gone"), { code: "ENOENT" }) },
      [SLICE],
    ],
  ];

  test.each(CASES)(
    "%s reports fail with the fix and the exit code stays",
    async (_n, world, fixes) => {
      const good = await doctor({ guard: machine().io });
      const r = await doctor({ guard: machine(world).io });
      expect(r.report.memory_guard).toBe("fail");
      for (const f of fixes) expect(r.report.memory_guard_detail).toContain(f);
      expect(r.text).toContain("memory_guard: fail");
      expect(r.code).toBe(good.code);
      expect(r.report.ok).toBe(good.report.ok);
    },
  );

  test("an inactive slice with a matching systemd value is could not check", async () => {
    const good = await doctor({ guard: machine().io });
    const r = await doctor({
      guard: machine({ show: { ControlGroup: "", MemoryMax: EXPECTED_MAX } }).io,
    });
    expect(r.report.memory_guard).toBe("could not check");
    expect(r.report.memory_guard_detail).toContain("not active");
    expect(r.code).toBe(good.code);
  });

  test("an unreadable /proc/swaps is could not check", async () => {
    const good = await doctor({ guard: machine().io });
    const r = await doctor({ guard: machine({ swaps: new Error("EACCES: denied") }).io });
    expect(r.report.memory_guard).toBe("could not check");
    expect(r.report.memory_guard_detail).toContain("EACCES: denied");
    expect(r.report.memory_guard_detail).not.toContain("sudo");
    expect(r.code).toBe(good.code);
  });

  test("no field on darwin and none on a worker", async () => {
    const good = await doctor({ guard: machine().io });
    const mac = await doctor({
      guard: machine({ memoryMax: "max", swaps: SWAPS_OFF, earlyoom: INACTIVE }).io,
      platform: "darwin",
    });
    expect(mac.report.memory_guard).toBeUndefined();
    expect(mac.code).toBe(good.code);
    expect(mac.report.ok).toBe(good.report.ok);
    const bad = machine({ memoryMax: "max", swaps: SWAPS_OFF, earlyoom: INACTIVE }).io;
    const worker = await doctor({ guard: bad, hq: true });
    const workerGood = await doctor({ guard: machine().io, hq: true });
    expect(worker.report.memory_guard).toBeUndefined();
    expect(worker.code).toBe(workerGood.code);
    expect(worker.report.ok).toBe(workerGood.report.ok);
  });
});

describe("config memory_low_percent", () => {
  const load = (value: unknown) => {
    const path = join(tempDir(), "config.json");
    writeFileSync(path, JSON.stringify({ memory_low_percent: value }));
    return loadConfig(path);
  };

  test("an integer from 1 to 80 loads", () => {
    for (const v of [1, 10, 80]) {
      const res = load(v);
      expect(res.ok && res.value.memory_low_percent).toBe(v);
    }
  });

  test("a config without the key loads as 10", () => {
    const path = join(tempDir(), "config.json");
    writeFileSync(path, "{}");
    const res = loadConfig(path);
    expect(res.ok && res.value.memory_low_percent).toBe(10);
  });

  test("0, 81, a fraction and a string are refused", () => {
    for (const v of [0, 81, 10.5, 12.5, "10"]) expect(load(v).ok).toBe(false);
  });
});
