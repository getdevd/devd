import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand, READY_SCRIPT } from "../../../src/cli/doctor.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { type Canned, fakeTransport, ran, readyOutput } from "../../helpers/fake-transport.ts";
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

async function doctor(ready: Canned["result"], args: string[] = []) {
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
      claudeProbe(ran(0, "2.1.40 (Claude Code)\n")),
      { machine: "vm2", argv: ["sh", "-c", READY_SCRIPT], result: ready },
    ]),
    exec: async () => {
      throw new Error("doctor started a process");
    },
  };
  const code = await doctorCommand(args, deps);
  return { code, out };
}

async function rows(stdout: string) {
  const res = await doctor(ran(0, stdout), ["--json"]);
  return { code: res.code, ...JSON.parse(res.out) };
}

describe("devd doctor: worker readiness from one ssh read", () => {
  test("version, tools and login all holding shows the machine green", async () => {
    const r = await rows(readyOutput(TEST_VERSION));
    expect(r.worker_ready.vm2.version.ok).toBe(true);
    expect(r.worker_ready.vm2.tools.ok).toBe(true);
    expect(r.worker_ready.vm2.login.ok).toBe(true);
    expect(r.ok).toBe(true);
    expect(r.code).toBe(0);
  });

  test("a devd of another version is red with its reason; tools and login stay green", async () => {
    const r = await rows(readyOutput("0.0.1"));
    expect(r.worker_ready.vm2.version.ok).toBe(false);
    expect(r.worker_ready.vm2.version.result).toBe("devd-version-mismatch");
    expect(r.worker_ready.vm2.tools.ok).toBe(true);
    expect(r.worker_ready.vm2.login.ok).toBe(true);
    expect(r.ok).toBe(false);
  });

  test("a missing tool is red and names the tool", async () => {
    const r = await rows(readyOutput(TEST_VERSION).replace("tool tmux ok", "tool tmux missing"));
    expect(r.worker_ready.vm2.tools.ok).toBe(false);
    expect(r.worker_ready.vm2.tools.detail).toContain("tmux");
    expect(r.worker_ready.vm2.version.ok).toBe(true);
    expect(r.ok).toBe(false);
  });

  test("a logged-out claude is red with its reason", async () => {
    const r = await rows(readyOutput(TEST_VERSION, false));
    expect(r.worker_ready.vm2.login.ok).toBe(false);
    expect(r.worker_ready.vm2.login.result).toBe("claude-logged-out");
    expect(r.ok).toBe(false);
  });

  test("the printed rows say ok or FAIL for each part", async () => {
    const res = await doctor(ran(0, readyOutput("0.0.1", false)));
    expect(res.out).toContain("FAIL machine vm2 devd version:");
    expect(res.out).toContain("ok   machine vm2 tools: ok");
    expect(res.out).toContain("FAIL machine vm2 claude login:");
    expect(res.out).toContain(
      "FAIL machine vm2: not ready: devd-version-mismatch, claude-logged-out",
    );
  });

  test("the machine row itself is green only when every part holds", async () => {
    expect((await doctor(ran(0, readyOutput(TEST_VERSION)))).out).toContain("ok   machine vm2: ok");
  });
});
