import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps, InitRunner } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { isSchedulerText, schedulerDeps } from "../../helpers/init-scheduler.ts";
import { tempDir } from "../../helpers/tmp.ts";

const TOOLS = ["git", "tmux", "gh", "bun", "claude"];

function run(opts: {
  missing?: string[];
  auth?: number;
  os?: "linux" | "darwin";
  home?: string;
  /** The exit code of the bwrap run; null: it did not end. */
  bwrap?: number | null;
  failScheduler?: boolean;
}) {
  const calls: string[] = [];
  const bwrapRuns: string[] = [];
  const runner: InitRunner = {
    os: opts.os ?? "linux",
    has: (t) => !(opts.missing ?? []).includes(t),
    claudeLoggedIn: async () => {
      calls.push("claude auth status");
      return opts.auth === undefined || opts.auth === 0;
    },
    run: async (argv) => {
      if (argv[0] === "bwrap") {
        bwrapRuns.push(argv.join(" "));
        return { code: opts.bwrap === undefined ? 0 : opts.bwrap, stdout: "" };
      }
      return argv[0] === "gh" && argv[1] === "api"
        ? { code: 0, stdout: '{"permissions":{"push":true}}' }
        : { code: 0, stdout: "x" };
    },
  };
  const home = opts.home ?? tempDir();
  let out = "";
  const base = depsFor(
    { home, clock: new FakeClock(1_000), env: { PATH: "/opt/bin:/usr/bin" } },
    (t) => (out += isSchedulerText(t) ? "" : t),
    () => {},
  );
  const deps: CliDeps = {
    ...base,
    ...schedulerDeps([], opts.failScheduler === true ? "enable" : null),
    // Init asks about bypass permissions mode first; a yes keeps the home folder's files as they are.
    initLinearIo: {
      ask: async (q) => (q.includes("bypass permissions mode") ? "yes" : ""),
      api: () => {
        throw new Error("no Linear call in this test");
      },
    },
    initRunner: runner,
    ...(opts.failScheduler === true ? { err: (t: string) => (out += t) } : {}),
  };
  return {
    calls,
    bwrapRuns,
    home,
    out: () => out,
    go: async () => {
      const mod = await import("../../../src/cli/init.ts").catch(() => null);
      expect(mod?.initCommand).toBeDefined();
      return (mod?.initCommand ?? (async () => -1))([], deps);
    },
  };
}

test("init reports one line per tool and the login state", async () => {
  const r = run({ missing: ["bun"] });
  await r.go();
  const lines = r.out().split("\n");
  expect(lines).toContain("bun: missing");
  for (const t of TOOLS.filter((x) => x !== "bun")) {
    expect(lines).toContain(`${t}: installed`);
  }
  expect(lines.some((l) => l.startsWith("claude login:"))).toBe(true);
});

test("init prints one install command per missing tool and exits 10", async () => {
  const systems: InitRunner["os"][] = ["linux", "darwin"];
  for (const os of systems) {
    const r = run({ missing: [...TOOLS], os });
    expect(await r.go()).toBe(10);
    const cmds = r
      .out()
      .split("\n")
      .filter((l) => l.startsWith("install "));
    expect(cmds).toHaveLength(5);
    const tool = os === "linux" ? "apt-get" : "brew";
    expect(cmds.find((c) => c.startsWith("install git"))).toContain(tool);
  }
});

test("init reports strace only on Linux and prints its install command when missing", async () => {
  const missing = run({ missing: ["strace"] });
  expect(await missing.go()).toBe(10);
  expect(missing.out().split("\n")).toContain("strace: missing");
  expect(missing.out().split("\n")).toContain("install strace: sudo apt-get install -y strace");

  const present = run({});
  expect(await present.go()).toBe(0);
  expect(present.out().split("\n")).toContain("strace: installed");
  expect(present.out()).not.toContain("strace: missing");
  expect(present.out()).not.toContain("install strace:");

  const darwin = run({ os: "darwin", missing: ["strace"] });
  expect(await darwin.go()).toBe(0);
  expect(darwin.out()).not.toContain("strace");
});

test("init prints claude auth login and exits 11 when logged out", async () => {
  const home = tempDir();
  const r = run({ auth: 1, home });
  expect(await r.go()).toBe(11);
  expect(r.out().split("\n")).toContain("claude auth login");
  expect(r.calls).toEqual(["claude auth status"]);
  expect(readdirSync(home).sort()).toEqual([".claude.json", ".config", ".devd"]);
  expect(existsSync(join(home, ".claude"))).toBe(false);
});

test("init exits 0 when logged in and a second run prints the same report", async () => {
  const home = tempDir();
  const a = run({ home });
  expect(await a.go()).toBe(0);
  const listing = () => readdirSync(home, { recursive: true }).sort();
  const before = listing();
  const b = run({ home });
  expect(await b.go()).toBe(0);
  expect(listing()).toEqual(before);
  expect(b.out()).toBe(a.out());
});

const SANDBOX_OK = [
  "sandbox bwrap: ok",
  "sandbox socat: ok",
  "sandbox srt: ok",
  "sandbox user namespaces: ok",
];

test("init with every sandbox tool prints the four ok lines, no install line, and exits 0", async () => {
  const r = run({});
  expect(await r.go()).toBe(0);
  const lines = r.out().split("\n");
  expect(lines.filter((l) => l.startsWith("sandbox "))).toEqual(SANDBOX_OK);
  expect(lines.some((l) => l.startsWith("install sandbox"))).toBe(false);
  expect(r.bwrapRuns).toEqual(["bwrap --ro-bind / / true"]);
});

test("init with socat missing names it and exits 10", async () => {
  const r = run({ missing: ["socat"] });
  expect(await r.go()).toBe(10);
  const lines = r.out().split("\n");
  expect(lines).toContain("sandbox socat: missing");
  expect(lines).toContain("install sandbox socat: sudo apt-get install -y socat");
});

test("init with bwrap missing prints no user-namespace line and runs no bwrap", async () => {
  const r = run({ missing: ["bwrap"] });
  expect(await r.go()).toBe(10);
  const lines = r.out().split("\n");
  expect(lines).toContain("sandbox bwrap: missing");
  expect(lines.some((l) => l.startsWith("sandbox user namespaces"))).toBe(false);
  expect(r.bwrapRuns).toEqual([]);
});

test("init with a failing or endless bwrap run prints user namespaces as missing", async () => {
  for (const bwrap of [1, null]) {
    const r = run({ bwrap });
    expect(await r.go()).toBe(10);
    const lines = r.out().split("\n");
    expect(lines).toContain("sandbox user namespaces: missing");
    expect(lines.some((l) => l.startsWith("install sandbox user namespaces: sudo sysctl"))).toBe(
      true,
    );
  }
});

test("init on darwin with srt missing prints only the srt sandbox line", async () => {
  const r = run({ os: "darwin", missing: ["srt"] });
  expect(await r.go()).toBe(10);
  expect(
    r
      .out()
      .split("\n")
      .filter((l) => l.startsWith("sandbox ")),
  ).toEqual(["sandbox srt: missing"]);
  expect(r.bwrapRuns).toEqual([]);
});

test("a failing later step exits 10 when a sandbox tool is missing, and 1 otherwise", async () => {
  const missing = run({ missing: ["socat"], failScheduler: true });
  expect(await missing.go()).toBe(10);
  expect(missing.out()).toContain("init: the scheduler step failed");
  expect(missing.out()).toContain("install sandbox socat:");
  const none = run({ failScheduler: true });
  expect(await none.go()).toBe(1);
  expect(none.out()).toContain("init: the scheduler step failed");
});
