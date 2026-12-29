import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configCommand } from "../../../src/cli/config.ts";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const project = (extra: Record<string, unknown> = {}) => ({
  repo: "/r",
  connection: "acmeco",
  teams: ["FRX", "AGX"],
  tracker_project: "Acmeco Social Q 1.1",
  ...extra,
});

async function run(projects: Record<string, unknown>, command: "config" | "doctor") {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const connection = {
    kind: "linear",
    workspace: "acme-ai",
    team: "FRX",
    api_key_env: "K",
    states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
  };
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: { acmeco: connection }, projects }),
  );
  let out = "";
  let err = "";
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
    err: (t) => {
      err += t;
    },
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
    exec: async () => {
      throw new Error("started a process");
    },
  };
  const code =
    command === "config" ? await configCommand(["check"], deps) : await doctorCommand([], deps);
  return { code, out, err };
}

test("config check and doctor refuse two projects on one scope, naming both", async () => {
  const projects = { "project-two-demo": project(), alpha: project() };
  for (const command of ["config", "doctor"]) {
    const res = await run(projects, command === "doctor" ? "doctor" : "config");
    expect(res.code).not.toBe(0);
    for (const part of ["project-two-demo", "alpha", "acme-ai", "Acmeco Social Q 1.1", "FRX"])
      expect(res.err).toContain(part);
    expect(res.out).not.toContain("devd config check: ok");
  }
});

test("config check passes with disjoint owns.teams and prints no warning", async () => {
  const res = await run(
    {
      "project-two-demo": project({ owns: { teams: ["FRX"] } }),
      alpha: project({ owns: { teams: ["AGX"] } }),
    },
    "config",
  );
  expect(res.code).toBe(0);
  expect(res.out).toBe("devd config check: ok\n");
  expect(res.err).toBe("");
});
