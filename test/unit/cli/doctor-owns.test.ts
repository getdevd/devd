/** `devd doctor` and `devd config check` name each project that sets no owns. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configCommand } from "../../../src/cli/config.ts";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CONNECTION = {
  kind: "linear",
  workspace: "w",
  team: "AGX",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};
const never = () => {
  throw new Error("not available");
};

function deps(home: string, out: (t: string) => void): CliDeps {
  return {
    clock: new FakeClock(1_000),
    env: { HOME: home, PATH: "/usr/bin" },
    cwd: home,
    out,
    err: () => {},
    which: (c) => (c === "devd" ? "/usr/bin/devd" : whichAll(c)),
    tracker: never,
    reviewer: never,
    verifyResults: never,
    runner: never,
    codeHost: never,
    git: never,
    readStdin: async () => "",
    probe: fakeProbe(),
    version: TEST_VERSION,
    // A worker's ssh to HQ is refused; the checks that follow need nothing here.
    exec: async () =>
      ok({
        pid: 1,
        exitCode: 255,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "Permission denied (publickey).\n",
        truncated: false,
        durationMs: 1,
      }),
  };
}

function home(config: unknown): string {
  const dir = tempDir();
  mkdirSync(join(dir, ".devd"));
  writeClaudePlugins(dir);
  writeFileSync(join(dir, ".devd", "config.json"), JSON.stringify(config));
  return dir;
}

async function doctor(config: unknown): Promise<string> {
  let out = "";
  await doctorCommand(
    [],
    deps(home(config), (t) => (out += t)),
  );
  return out;
}

async function check(config: unknown): Promise<string> {
  let out = "";
  await configCommand(
    ["check"],
    deps(home(config), (t) => (out += t)),
  );
  return out;
}

const project = (extra: object = {}) => ({ repo: "/r", connection: "c", ...extra });
const LINE = "owns is not set; devd changes nothing; add one: devd config owns add --project";

test("a project with no owns gets the line with the command, in doctor and in config check", async () => {
  const config = { connections: { c: CONNECTION }, projects: { devd: project() } };
  for (const out of [await doctor(config), await check(config)]) {
    expect(out).toContain(`devd: ${LINE} devd teams <PREFIX>`);
  }
});

test("a project that sets owns gets no line", async () => {
  const config = {
    connections: { c: CONNECTION },
    projects: { devd: project({ owns: { teams: ["AGX"] } }) },
  };
  expect(await doctor(config)).not.toContain("owns is not set");
  expect(await check(config)).not.toContain("owns is not set");
});

test("a worker machine gets no line", async () => {
  const config = {
    hq: { host: "hq.net", user: "dev", key: "/k" },
    connections: { c: CONNECTION },
    projects: { devd: project() },
  };
  expect(await doctor(config)).not.toContain("owns is not set");
  expect(await check(config)).not.toContain("owns is not set");
});
