import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import type { ProviderError } from "../../../src/machines/provider.ts";
import { fakeProviders } from "../../helpers/fake-provider.ts";
import { type Canned, fakeTransport, ran } from "../../helpers/fake-transport.ts";
import { TEST_VERSION } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Loaded here, so a base without the check fails by assertion, not at load.
const sandboxMod = await import("../../../src/sessions/claude/sandbox.ts").catch(() => null);
const sandboxCheckScript = (): string => sandboxMod?.sandboxCheckScript() ?? "no sandbox check";

const OLD = {
  claude_model: "m",
  machines: {
    hq: { slots: 4 },
    old: {
      slots: 2,
      ssh: { host: "old.net", user: "dev", key: "/k/old" },
      repos: { devd: ["/home/dev/devd"] },
    },
  },
};

// What the fake provider answers to identity() for vm1 (test/helpers/fake-provider.ts).
const IDENTITY = { id: "id-vm1", probe: ["fake-instance-id"] };

const BASE = [
  "--gce",
  "vm1",
  "--project",
  "p",
  "--zone",
  "z",
  "--account",
  "a@b.c",
  "--host",
  "vm.net",
  "--user",
  "dev",
  "--key",
  "/k/vm",
];

type Setup = {
  config?: unknown;
  status?: "running" | "stopped" | ProviderError;
  table?: Canned[];
};

const answer = (argv: string[], result: Canned["result"]): Canned => ({
  machine: "vm",
  argv,
  result,
});
const GOOD: Canned[] = [
  answer(["sh", "-c", sandboxCheckScript()], ran(0)),
  answer(["devd", "--version"], ran(0, `${TEST_VERSION}\n`)),
  answer(IDENTITY.probe, ran(0, `${IDENTITY.id}\n`)),
  answer(["git", "-C", "/a", "rev-parse", "--is-inside-work-tree"], ran(0, "true\n")),
  answer(["git", "-C", "/b", "rev-parse", "--is-inside-work-tree"], ran(0, "true\n")),
  answer(["git", "-C", "/a=b", "rev-parse", "--is-inside-work-tree"], ran(0, "true\n")),
  answer(["git", "-C", "/c", "rev-parse", "--is-inside-work-tree"], ran(0, "true\n")),
  answer(["git", "-C", "/bad", "rev-parse", "--is-inside-work-tree"], ran(128, "true\n")),
  answer(["git", "-C", "/bare", "rev-parse", "--is-inside-work-tree"], ran(0, "false\n")),
];

function rig(setup: Setup = {}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const path = join(home, ".devd", "config.json");
  if (setup.config !== undefined) writeFileSync(path, JSON.stringify(setup.config, null, 2));
  const providers = fakeProviders({ vm1: setup.status ?? "running" });
  const transport = fakeTransport(setup.table ?? GOOD);
  let out = "";
  let errText = "";
  const never = (what: string) => () => {
    throw new Error(`no ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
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
    version: TEST_VERSION,
    transport,
    providers: providers.factory,
  };
  const bytes = () => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  };
  // Loaded inside the test, so a base without the command fails by assertion, not at load.
  const run = async (args: string[]) => {
    const mod = await import("../../../src/cli/machine.ts").catch(() => null);
    expect(mod?.machineCommand).toBeDefined();
    return (mod?.machineCommand ?? (async () => -1))(args, deps);
  };
  return { run, bytes, path, out: () => out, err: () => errText, transport, providers };
}

describe("devd machine add", () => {
  test("a valid add writes only the new machine", async () => {
    const r = rig({ config: OLD });
    const code = await r.run(["add", "vm", ...BASE]);
    expect(r.err()).toBe("");
    expect(code).toBe(0);
    expect(r.out()).toBe("added vm\n");
    expect(JSON.parse(r.bytes() ?? "")).toEqual({
      ...OLD,
      machines: {
        ...OLD.machines,
        vm: {
          slots: 1,
          ssh: { host: "vm.net", user: "dev", key: "/k/vm" },
          provider: { kind: "gce", project: "p", zone: "z", instance: "vm1", account: "a@b.c" },
        },
      },
    });
    expect(loadConfig(r.path).ok).toBe(true);
  });

  test("a missing config file is created", async () => {
    const r = rig();
    expect(await r.run(["add", "vm", ...BASE, "--slots", "3"])).toBe(0);
    const loaded = loadConfig(r.path);
    expect(loaded.ok && loaded.value.machines?.vm?.slots).toBe(3);
  });

  test("a repeated --repo name appends its paths in order; the value splits at the first =", async () => {
    const r = rig({ config: OLD });
    const code = await r.run([
      "add",
      "vm",
      ...BASE,
      "--repo",
      "devd=/a",
      "--repo",
      "devd=/b",
      "--repo",
      "x=/a=b",
      "--repo",
      "constructor=/c",
    ]);
    expect(r.err()).toBe("");
    expect(code).toBe(0);
    const loaded = loadConfig(r.path);
    expect(loaded.ok && loaded.value.machines?.vm?.repos).toEqual({
      devd: ["/a", "/b"],
      x: ["/a=b"],
      constructor: ["/c"],
    });
  });

  const refusals: [string, string[], Setup, string][] = [
    ["alias hq", ["add", "hq", ...BASE], { config: OLD }, "alias"],
    ["alias listed", ["add", "old", ...BASE], { config: OLD }, "alias"],
    ["--slots 0", ["add", "vm", ...BASE, "--slots", "0"], { config: OLD }, "config"],
    ["relative key", ["add", "vm", ...BASE.slice(0, -1), "rel/key"], { config: OLD }, "config"],
    ["empty repo name", ["add", "vm", ...BASE, "--repo", "=/a"], { config: OLD }, "repo"],
    ["empty repo path", ["add", "vm", ...BASE, "--repo", "a="], { config: OLD }, "repo"],
    [
      "status fails",
      ["add", "vm", ...BASE],
      { config: OLD, status: { kind: "failed", exitCode: 1, detail: "not found" } },
      "provider",
    ],
    ["not running", ["add", "vm", ...BASE], { config: OLD, status: "stopped" }, "provider"],
    ["ssh fails", ["add", "vm", ...BASE], { config: OLD, table: [] }, "ssh"],
    [
      "devd missing",
      ["add", "vm", ...BASE],
      { config: OLD, table: [answer(["devd", "--version"], ran(127))] },
      "ssh",
    ],
    [
      "version differs",
      ["add", "vm", ...BASE],
      { config: OLD, table: [answer(["devd", "--version"], ran(0, "0.0.1\n"))] },
      "version",
    ],
    [
      "repo: git exits non-zero",
      ["add", "vm", ...BASE, "--repo", "devd=/bad"],
      { config: OLD },
      "repo",
    ],
    [
      "repo: git prints false",
      ["add", "vm", ...BASE, "--repo", "devd=/bare"],
      { config: OLD },
      "repo",
    ],
    [
      "repo: git cannot run",
      ["add", "vm", ...BASE, "--repo", "devd=/nope"],
      { config: OLD },
      "repo",
    ],
    [
      "another instance id",
      ["add", "vm", ...BASE],
      {
        config: OLD,
        table: [
          answer(["sh", "-c", sandboxCheckScript()], ran(0)),
          answer(["devd", "--version"], ran(0, `${TEST_VERSION}\n`)),
          answer(IDENTITY.probe, ran(0, "id-other-project\n")),
        ],
      },
      "identity",
    ],
    [
      "config does not parse",
      ["add", "vm", ...BASE],
      { config: { machines: { a: { slots: 0 } } } },
      "config",
    ],
  ];
  for (const [name, args, setup, check] of refusals) {
    test(`refuses: ${name}`, async () => {
      const r = rig(setup);
      const before = r.bytes();
      const code = await r.run(args);
      expect(code).toBe(1);
      expect(r.out()).toBe("");
      expect(r.err()).toStartWith(`devd machine add: ${check}: `);
      expect(r.err().trimEnd().split("\n")).toHaveLength(1);
      expect(r.bytes()).toBe(before);
    });
  }

  test("refuses a machine whose sandbox check fails, and writes nothing", async () => {
    const table = [
      answer(
        ["sh", "-c", sandboxCheckScript()],
        ran(
          1,
          "install sandbox socat: sudo apt-get install -y socat\ninstall sandbox srt: bun add -g srt\n",
        ),
      ),
      ...GOOD.slice(1),
    ];
    const r = rig({ config: OLD, table });
    const before = r.bytes();
    expect(await r.run(["add", "vm", ...BASE])).toBe(1);
    expect(r.err()).toBe(
      "devd machine add: sandbox: install sandbox socat: sudo apt-get install -y socat; install sandbox srt: bun add -g srt\n",
    );
    expect(r.bytes()).toBe(before);
  });

  test("missing flags are a usage error", async () => {
    const r = rig({ config: OLD });
    expect(await r.run(["add", "vm"])).toBe(2);
    expect(await r.run(["rename", "vm"])).toBe(2);
  });

  test("two adds of different aliases at once both end in the config", async () => {
    const table = [...GOOD, ...GOOD.map((c) => ({ ...c, machine: "vm2" }))];
    const r = rig({ config: OLD, table });
    const codes = await Promise.all([
      r.run(["add", "vm", ...BASE]),
      r.run(["add", "vm2", ...BASE]),
    ]);
    expect(r.err()).toBe("");
    expect(codes).toEqual([0, 0]);
    const loaded = loadConfig(r.path);
    expect(loaded.ok && Object.keys(loaded.value.machines ?? {}).sort()).toEqual([
      "hq",
      "old",
      "vm",
      "vm2",
    ]);
  });
});
