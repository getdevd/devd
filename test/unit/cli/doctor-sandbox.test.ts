import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { SandboxHostResult } from "../../../src/sessions/claude/sandbox.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const FIX = "sudo apt-get install -y bubblewrap";
const LACKS_BWRAP: SandboxHostResult = { ok: false, missing: [{ what: "bwrap", fix: FIX }] };

async function doctor(sandboxHost: SandboxHostResult, args: string[]) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeClaudePlugins(home);
  let out = "";
  const never = () => {
    throw new Error("not available");
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, PATH: "/usr/bin" },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: (c) => (c === "devd" ? "/usr/bin/devd" : whichAll(c)),
    tracker: never,
    reviewer: never,
    verifyResults: never,
    runner: never,
    codeHost: never,
    git: never,
    readStdin: async () => "",
    probe: { ...fakeProbe(), sandboxHost: async () => sandboxHost },
    version: TEST_VERSION,
    exec: async () => {
      throw new Error("doctor started a process");
    },
  };
  return { code: await doctorCommand(args, deps), out };
}

test("sandbox_host is the probe result and changes neither ok nor the exit code", async () => {
  const lacking = await doctor(LACKS_BWRAP, ["--json"]);
  const fine = await doctor({ ok: true }, ["--json"]);
  const bad = JSON.parse(lacking.out);
  const good = JSON.parse(fine.out);
  expect(bad.sandbox_host).toEqual(LACKS_BWRAP);
  expect(good.sandbox_host).toEqual({ ok: true });
  expect(bad.ok).toBe(good.ok);
  expect(lacking.code).toBe(fine.code);
});

test("the text report prints one note line per missing item", async () => {
  const res = await doctor(LACKS_BWRAP, []);
  expect(res.out).toContain(`note sandbox bwrap missing (fix: ${FIX})\n`);
  const fine = await doctor({ ok: true }, []);
  expect(fine.out).toContain("ok   sandbox host: ");
});
