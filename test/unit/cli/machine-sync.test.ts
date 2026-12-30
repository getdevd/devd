import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { err, type Result } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import type { ExecOptions, Transport, TransportError } from "../../../src/remote/transport.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Reply = Result<RunOutput, TransportError>;
/**
 * What one machine answers: the replies to its `devd --version` reads in order (the last
 * repeats), its install, and its `claude plugin list` replies (the last repeats). Without
 * plugin replies, the plugin is at the version of the last binary read.
 */
type Script = { reads: Reply[]; install?: Reply; plugins?: Reply[] };
type Call = { machine: string; argv: readonly string[]; opts: ExecOptions };

const INSTALL_TEXT = readFileSync(join(import.meta.dir, "../../../scripts/install.sh"), "utf8");
const ver = (v: string) => ran(0, `${v}\n`);
const timeout = (): Reply => err({ kind: "timeout", timeoutMs: 1 });
const unreachable = (): Reply => err({ kind: "unreachable", detail: "x" });
const plug = (v: string) => ran(0, `  ❯ devd-next@devd-next\n    Version: ${v}\n`);

/** Both machines read 0.0.1, then 9.9.9 after their install. */
const UPGRADE: Script = { reads: [ver("0.0.1"), ver("9.9.9")], install: ran(0) };

function rig(
  scripts: Record<string, Script>,
  config: object = { release: { plugin_id: "devd-next@devd-next", repo: "o/r" } },
) {
  const home = tempDir();
  const devd = join(home, ".devd");
  mkdirSync(devd);
  // The config lists the machines in the order of `scripts`, whatever that order is.
  const machines = Object.fromEntries(
    Object.keys(scripts).map((a) => [
      a,
      a === "hq" ? { slots: 1 } : { slots: 1, ssh: { host: `${a}.net`, user: "dev", key: "/k" } },
    ]),
  );
  writeFileSync(
    join(devd, "config.json"),
    JSON.stringify({ claude_model: "m", machines, ...config }),
  );
  const calls: Call[] = [];
  /** The cleanup installs, kept apart from `calls`: every synced machine gets one. */
  const cleanups: Call[] = [];
  const seen: Record<string, number> = {};
  const pluginSeen: Record<string, number> = {};
  const lastRead: Record<string, Reply> = {};
  const pluginReply = (machine: string, s: Script): Reply => {
    const p = pluginSeen[machine] ?? 0;
    pluginSeen[machine] = p + 1;
    if (s.plugins === undefined) {
      const b = lastRead[machine];
      return plug(b?.ok === true ? b.value.stdout.trim() : "");
    }
    const r = s.plugins[Math.min(p, s.plugins.length - 1)];
    if (r === undefined) throw new Error("no plugin read");
    return r;
  };
  const recordCleanup = (into: Call[], call: Call) => {
    if (call.argv[4] !== "~/.devd/config.json") into.push(call);
  };
  const transport: Transport = {
    async exec(machine, argv, opts) {
      if (argv[0] === "sh") {
        // The read of the worker config is not a cleanup install.
        recordCleanup(cleanups, { machine, argv, opts });
        return ran(0);
      }
      calls.push({ machine, argv, opts });
      if (argv[0] === "gh") return ran(127); // no gh: the old install path
      const s = scripts[machine];
      if (s === undefined) throw new Error(`no script for ${machine}`);
      if (argv[0] === "env") return s.install ?? ran(0);
      if (argv[0] === "claude") return pluginReply(machine, s);
      const n = seen[machine] ?? 0;
      seen[machine] = n + 1;
      const r = s.reads[Math.min(n, s.reads.length - 1)];
      if (r === undefined) throw new Error("no read");
      lastRead[machine] = r;
      return r;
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
  const withStore = <T>(f: (s: Store) => T): T => {
    const s = Store.open(join(devd, "devd.db"), clock);
    if (!s.ok) throw new Error("store");
    try {
      return f(s.value);
    } finally {
      s.value.close();
    }
  };
  const power = (machine: string, state: "stopped" | "stopping") =>
    withStore((s) => s.setMachinePower({ machine, state, changed_at: 1, idle_polls: 0 }));
  const session = (machine: string, status: "running" | "gone") =>
    withStore((s) =>
      s.insertSession({
        session_id: `s-${machine}-${status}`,
        name: `eng:${machine}-${status}`,
        role: "engineer",
        card_id: null,
        project: "p",
        machine,
        runtime: "claude",
        handle: `h-${machine}-${status}`,
        cwd: "/unused",
        status,
        started_at: 1,
      }),
    );
  const events = () => withStore((s) => s.eventsOfKind("machine.sync"));
  const run = async (args: string[]) => {
    const mod = await import("../../../src/cli/machine.ts").catch(() => null);
    expect(mod?.machineCommand).toBeDefined();
    return (mod?.machineCommand ?? (async () => -1))(["sync", ...args], deps);
  };
  return {
    run,
    calls,
    cleanups,
    power,
    session,
    events,
    devd,
    clock,
    out: () => out,
    err: () => errText,
  };
}

describe("devd machine sync", () => {
  test("syncs HQ first, then workers in alias order, and skips a stopped one", async () => {
    const r = rig({ w2: UPGRADE, hq: UPGRADE, w1: UPGRADE });
    r.power("w2", "stopped");
    expect(await r.run(["9.9.9"])).toBe(0);
    expect(r.out()).toBe(
      "hq: installed 0.0.1 -> 9.9.9\nw1: installed 0.0.1 -> 9.9.9\nw2: skipped (stopped)\n",
    );
    expect(r.calls.some((c) => c.machine === "w2")).toBe(false);
    const installs = r.calls.filter((c) => c.argv[0] === "env");
    expect(installs.map((c) => c.machine)).toEqual(["hq", "w1"]);
    for (const c of installs) {
      expect(c.argv).toEqual(["env", "DEVD_RELEASE_REPO=o/r", "bash", "-s", "--", "9.9.9"]);
      expect(c.opts).toEqual({ timeoutMs: 5 * 60 * 1000, stdin: INSTALL_TEXT });
    }
    for (const c of r.calls.filter((c) => c.argv[0] !== "env")) {
      // hygiene-allow real-deadline: an expected value, not a wait.
      expect(c.opts).toEqual({ timeoutMs: 20_000 });
    }
    for (const c of r.calls) expect(["hq", "w1"]).toContain(c.machine);
  });

  test("stopping is skipped, a current version is ok, a failed read still installs", async () => {
    const r = rig({
      hq: { reads: [ver("9.9.9")] },
      w1: { reads: [ver("9.9.9")] },
      w2: { reads: [ran(0, "9.9.9\n")] },
      w3: { reads: [ran(1, "9.9.9\n"), ver("9.9.9")], install: ran(0) },
    });
    r.power("w2", "stopping");
    expect(await r.run(["9.9.9"])).toBe(0);
    expect(r.out().split("\n")).toEqual([
      "hq: ok 9.9.9",
      "w1: ok 9.9.9",
      "w2: skipped (stopped)",
      "w3: installed none -> 9.9.9",
      "",
    ]);
    expect(r.calls.filter((c) => c.machine === "w2")).toEqual([]);
    expect(r.calls.filter((c) => c.machine === "w1" && c.argv[0] === "env")).toEqual([]);
  });

  test("each synced machine gets the cleanup install once; a skipped one gets none", async () => {
    const r = rig({ hq: UPGRADE, w1: UPGRADE, w2: UPGRADE });
    r.power("w2", "stopped");
    expect(await r.run(["9.9.9"])).toBe(0);
    const mod = await import("../../../src/machines/cleanup.ts").catch(() => null);
    expect(mod?.CLEANUP_CRON).toBeDefined();
    expect(r.cleanups.map((c) => c.machine)).toEqual(["hq", "w1"]);
    for (const c of r.cleanups)
      expect(c.argv.at(-3)).toBe(mod?.cleanupCron(1, undefined, {}, true));
  });

  test("a machine outside release.sync_machines still gets the install and cleanup", async () => {
    const r = rig(
      { hq: UPGRADE, w1: UPGRADE, w2: UPGRADE },
      { release: { plugin_id: "devd-next@devd-next", repo: "o/r", sync_machines: ["hq", "w1"] } },
    );
    expect(await r.run(["9.9.9"])).toBe(0);
    expect(r.cleanups.map((c) => c.machine)).toEqual(["hq", "w1", "w2"]);
    expect(r.calls.some((c) => c.machine === "w2")).toBe(true);
  });

  test("an HQ failure skips every worker and is recorded", async () => {
    const r = rig({
      hq: {
        reads: [ver("0.0.1")],
        install: ran(1, "", "noise\ninstall.sh: could not download x\n\n"),
      },
      w1: UPGRADE,
      w2: UPGRADE,
    });
    expect(await r.run(["9.9.9"])).toBe(1);
    expect(r.out()).toBe(
      "hq: failed: install.sh: could not download x\nw1: skipped (HQ failed)\nw2: skipped (HQ failed)\n",
    );
    expect(r.calls.some((c) => c.machine !== "hq")).toBe(false);
    const [event] = r.events();
    expect(event?.data).toMatchObject({
      results: [
        { machine: "hq", result: "failed: install.sh: could not download x" },
        { machine: "w1", result: "skipped (HQ failed)" },
        { machine: "w2", result: "skipped (HQ failed)" },
      ],
    });
  });

  test("worker failures are named and the other workers are still synced", async () => {
    const ok9 = { reads: [ver("9.9.9")] };
    const r = rig({
      hq: ok9,
      a: { reads: [ver("0.0.1"), ver("0.0.1")], install: ran(0) },
      b: { reads: [ver("0.0.1"), ver("9.9.9")], install: ran(1) },
      c: { reads: [ver("0.0.1")], install: timeout() },
      d: { reads: [unreachable()] },
      e: { reads: [ran(0, "  \n")], install: ran(0) },
      f: { reads: [ver("0.0.1"), timeout()], install: ran(0) },
      g: { reads: [ver("0.0.1"), ran(1, "9.9.9\n")], install: ran(0) },
      h: { reads: [ver("0.0.1"), ran(0, "")], install: ran(0) },
      z: UPGRADE,
    });
    r.session("d", "running");
    expect(await r.run(["9.9.9"])).toBe(1);
    expect(r.out().split("\n")).toEqual([
      "hq: ok 9.9.9",
      "a: failed: still 0.0.1 after install",
      "b: failed: install.sh exit 1",
      "c: failed: timeout",
      "d: failed: unreachable",
      "e: failed: still none after install",
      "f: failed: timeout after install",
      "g: failed: still none after install",
      "h: failed: still none after install",
      "z: installed 0.0.1 -> 9.9.9",
      "",
    ]);
    expect(r.calls.filter((c) => c.machine === "d" && c.argv[0] === "env")).toEqual([]);
  });

  test("with no release.sync_machines every configured machine gets one install", async () => {
    const r = rig({ hq: UPGRADE, a: UPGRADE, b: UPGRADE, c: UPGRADE });
    expect(await r.run(["9.9.9"])).toBe(0);
    const installs = r.calls.filter((c) => c.argv[0] === "env");
    expect(installs.map((c) => c.machine)).toEqual(["hq", "a", "b", "c"]);
    for (const c of installs) expect(c.argv.at(-1)).toBe("9.9.9");
  });

  test("a stopped and an offline machine each print a skipped line", async () => {
    const r = rig({
      hq: { reads: [ver("9.9.9")] },
      a: { reads: [ver("9.9.9")] },
      b: { reads: [unreachable()] },
    });
    r.power("a", "stopped");
    r.session("b", "gone");
    expect(await r.run(["9.9.9"])).toBe(0);
    const lines = r.out().split("\n");
    expect(lines.find((l) => l.startsWith("a: "))?.startsWith("a: skipped (")).toBe(true);
    expect(lines.find((l) => l.startsWith("b: "))?.startsWith("b: skipped (")).toBe(true);
  });

  test("an unreachable worker with no live session is skipped as offline", async () => {
    const r = rig({ hq: { reads: [ver("9.9.9")] }, w1: { reads: [unreachable()] } });
    r.session("w1", "gone");
    expect(await r.run(["9.9.9"])).toBe(0);
    expect(r.out()).toBe("hq: ok 9.9.9\nw1: skipped (offline)\n");
    expect(r.events()[0]?.data).toMatchObject({
      results: [
        { machine: "hq", result: "ok 9.9.9" },
        { machine: "w1", result: "skipped (offline)" },
      ],
    });
    const live = rig({ hq: { reads: [ver("9.9.9")] }, w1: { reads: [unreachable()] } });
    live.session("w1", "running");
    expect(await live.run(["9.9.9"])).toBe(1);
    expect(live.out()).toBe("hq: ok 9.9.9\nw1: failed: unreachable\n");
  });

  test("a blank first read gives old none", async () => {
    const r = rig({
      hq: { reads: [ver("9.9.9")] },
      w1: { reads: [ran(0, "  \n"), ver("9.9.9")], install: ran(0) },
    });
    expect(await r.run(["9.9.9"])).toBe(0);
    expect(r.out()).toContain("w1: installed none -> 9.9.9\n");
  });

  test("a worker config refuses and runs nothing", async () => {
    const r = rig({ hq: UPGRADE }, { hq: { host: "hq.net", user: "dev", key: "/k" } });
    expect(await r.run(["9.9.9"])).toBe(2);
    expect(r.err()).toContain("devd machine sync runs on HQ");
    expect(r.calls).toEqual([]);
    expect(r.events()).toEqual([]);
  });

  test("a held lock prints a note; a finished run frees the lock", async () => {
    const r = rig({ hq: { reads: [ver("9.9.9")] }, w1: { reads: [timeout()] } });
    mkdirSync(join(r.devd, "locks"));
    const lock = await acquireLock(
      join(r.devd, "locks", "machine-sync.lock"),
      { timeoutMs: 0 },
      { clock: r.clock },
    );
    if (!lock.ok) throw new Error("could not take the lock");
    expect(await r.run([])).toBe(0);
    expect(r.out()).toBe("machine sync already running\n");
    expect(r.calls).toEqual([]);
    expect(r.events()).toEqual([]);
    lock.value.release();
    // w1 runs a session and times out, so both runs exit 1; each still finds the lock free.
    r.session("w1", "running");
    expect(await r.run([])).toBe(1);
    expect(await r.run([])).toBe(1);
    expect(r.events().length).toBe(2);
  });

  test("a clean run frees the lock too", async () => {
    const r = rig({ hq: { reads: [ver("9.9.9")] } });
    expect(await r.run(["9.9.9"])).toBe(0);
    expect(await r.run(["9.9.9"])).toBe(0);
    expect(r.out()).toBe("hq: ok 9.9.9\nhq: ok 9.9.9\n");
  });

  test("one event holds version, attempt and results; a bad version writes none", async () => {
    const r = rig({ hq: UPGRADE, w1: UPGRADE });
    expect(await r.run(["9.9.9", "--attempt", "a1"])).toBe(0);
    const [event, ...rest] = r.events();
    expect(rest).toEqual([]);
    expect(event?.data).toEqual({
      version: "9.9.9",
      attempt: "a1",
      results: [
        { machine: "hq", result: "installed 0.0.1 -> 9.9.9" },
        { machine: "w1", result: "installed 0.0.1 -> 9.9.9" },
      ],
    });
    const n = r.calls.length;
    expect(await r.run(["1.2"])).toBe(2);
    expect(r.calls.length).toBe(n);
    expect(r.events().length).toBe(1);
  });

  test("the version defaults to the running devd", async () => {
    const r = rig({ hq: { reads: [ver("0.0.1"), ver("7.7.7")], install: ran(0) } });
    expect(await r.run([])).toBe(0);
    const install = r.calls.find((c) => c.argv[0] === "env");
    expect(install?.argv).toEqual(["env", "DEVD_RELEASE_REPO=o/r", "bash", "-s", "--", "7.7.7"]);
    const [event] = r.events();
    expect(event?.data).toMatchObject({ attempt: null });
  });
});

test("synchronizes every configured machine even when release.sync_machines omits one", async () => {
  const r = rig(
    { hq: UPGRADE, w1: UPGRADE, w2: UPGRADE },
    { release: { sync_machines: ["hq", "w2"], repo: "o/r" } },
  );
  expect(await r.run(["9.9.9"])).toBe(0);
  expect([...new Set(r.calls.map((c) => c.machine))]).toEqual(["hq", "w1", "w2"]);
});

test("refuses invalid targets before contacting machines", async () => {
  for (const targets of [[], ["w1"], ["hq", "missing"]]) {
    const r = rig(
      { hq: UPGRADE, w1: UPGRADE },
      { release: { sync_machines: targets, repo: "o/r" } },
    );
    expect(await r.run(["9.9.9"])).not.toBe(0);
    expect(r.calls).toEqual([]);
  }
});

test("refuses a version outside the sync grammar before any transport call", async () => {
  const bad = [
    "1000000000000000.2.3",
    "1.1000000000000000.3",
    "1.2.1000000000000000",
    "01.2.3",
    "1.02.3",
    "1.2.03",
    "1.2.3-rc1",
    "1.2.3 ",
    "v1.2.3",
  ];
  for (const v of bad) {
    const r = rig({ hq: UPGRADE });
    expect(await r.run([v])).toBe(2);
    expect(r.err()).toContain("usage: devd machine sync [<version>] [--attempt <id>]");
    expect(r.calls).toEqual([]);
    expect(r.events()).toEqual([]);
  }
});

test("accepts 15-digit parts", async () => {
  const v = "999999999999999.999999999999999.999999999999999";
  const r = rig({ hq: { reads: [ver(v)] } });
  expect(await r.run([v])).toBe(0);
  expect(r.out()).toBe(`hq: ok ${v}\n`);
});

test("a binary at the version with no plugin installs the plugin", async () => {
  const r = rig({
    hq: { reads: [ver("9.9.9")] },
    w1: { reads: [ver("9.9.9")], plugins: [ran(0, "No plugins installed.\n"), plug("9.9.9")] },
  });
  expect(await r.run(["9.9.9"])).toBe(0);
  expect(r.out()).toBe("hq: ok 9.9.9\nw1: installed plugin none -> 9.9.9\n");
  expect(r.calls.filter((c) => c.machine === "w1").map((c) => c.argv.join(" "))).toEqual([
    "devd --version",
    "claude plugin list",
    "gh auth status",
    "env DEVD_RELEASE_REPO=o/r bash -s -- 9.9.9",
    "devd --version",
    "claude plugin list",
  ]);
});
