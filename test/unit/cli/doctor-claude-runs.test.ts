import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err } from "../../../src/core/result.ts";
import { type Canned, fakeTransport, ran, workerReady } from "../../helpers/fake-transport.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SSH = { host: "vm.tail.net", user: "dev", key: "/keys/id" };
const CONFIG = { machines: { vm2: { slots: 1, ssh: SSH } } };

const CLAUDE_VERSION_ARGV = [
  "sh",
  "-c",
  "p=$(printf '%s' \"$PATH\" | tr ':' '\\n' | grep -vxF -e '' -e \"$HOME/.local/bin\" | paste -sd: -); [ -z \"$p\" ] || p=\":$p\"; " +
    'PATH="$HOME/.local/bin$p" claude --version 2>&1',
];

const claudeProbe = (result: Canned["result"]): Canned => ({
  machine: "vm2",
  argv: CLAUDE_VERSION_ARGV,
  result,
});

async function doctor(claude: Canned["result"], args: string[] = []) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeClaudePlugins(home);
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  let out = "";
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, PATH: "/usr/bin" },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: (c) => (c === "devd" ? "/usr/bin/devd" : whichAll(c)),
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: () => {
      throw new Error("no verify results");
    },
    runner: () => {
      throw new Error("no runner");
    },
    codeHost: () => {
      throw new Error("no code host");
    },
    git: () => {
      throw new Error("no git");
    },
    readStdin: async () => "",
    probe: fakeProbe(),
    version: TEST_VERSION,
    transport: fakeTransport([
      { machine: "vm2", argv: ["true"], result: ran(0) },
      { machine: "vm2", argv: ["command", "-v", "devd"], result: ran(0, "/usr/local/bin/devd\n") },
      { machine: "vm2", argv: ["devd", "--version"], result: ran(0, `${TEST_VERSION}\n`) },
      claudeProbe(claude),
      workerReady("vm2", TEST_VERSION),
    ]),
    exec: async () => {
      throw new Error("doctor started a process");
    },
  };
  const code = await doctorCommand(args, deps);
  return { code, out };
}

async function claudeCheck(claude: Canned["result"]) {
  const res = await doctor(claude, ["--json"]);
  const report = JSON.parse(res.out);
  return { code: res.code, ok: report.ok, found: report.claude_runs?.vm2 };
}

describe("devd doctor: claude runs on a machine", () => {
  test("a failing claude --version fails the machine, with its name and the error text", async () => {
    const res = await claudeCheck(ran(127, "sh: 1: claude: not found\n"));
    expect(res.found).toBeDefined();
    expect(res.found.ok).toBe(false);
    expect(res.found.result).toBe("claude-version-failed");
    expect(res.found.detail).toBe("vm2: sh: 1: claude: not found");
    expect(res.ok).toBe(false);
    expect(res.code).toBe(1);
  });

  test("a claude that prints a version passes", async () => {
    const res = await claudeCheck(ran(0, "2.1.40 (Claude Code)\n"));
    expect(res.found).toBeDefined();
    expect(res.found.ok).toBe(true);
    expect(res.found.result).toBe("ok");
    expect(res.ok).toBe(true);
    expect(res.code).toBe(0);
  });

  test("a claude that could not be run over the transport reports its error text", async () => {
    const res = await claudeCheck(err({ kind: "unreachable", detail: "no route to vm.tail.net" }));
    expect(res.found).toBeDefined();
    expect(res.found.ok).toBe(false);
    expect(res.found.result).toBe("claude-not-run");
    expect(res.found.detail).toBe("vm2: unreachable: no route to vm.tail.net");
    expect(res.code).toBe(1);
  });
});
