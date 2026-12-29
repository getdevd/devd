/**
 * `devd kit import` keeps the other entries and refuses a malformed file; `devd doctor` and
 * `devd setup --project` print the kit's resources that a check cannot reach.
 */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { kitCommand, kitEntryFor } from "../../../src/cli/kit.ts";
import { setupCommand } from "../../../src/cli/setup.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { preflightAllPaths } from "../../../src/core/config.ts";
import { kitPath } from "../../../src/core/kit.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const output = (exitCode: number, stdout: string): RunOutput => ({
  pid: 1,
  exitCode,
  signal: null,
  timedOut: false,
  stdout,
  stderr: "",
  truncated: false,
  durationMs: 0,
});

const entry = (name: string, check = "true", use = "use it") => ({
  name,
  aliases: [],
  check,
  use,
  cap: "no spend",
});

function rig(config: unknown = { connections: {}, projects: {} }) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeClaudePlugins(home);
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const ran: string[] = [];
  const log = { out: "", err: "", ran };
  const never = () => {
    throw new Error("not available");
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, PATH: "/usr/bin" },
    cwd: home,
    out: (t) => {
      log.out += t;
    },
    err: (t) => {
      log.err += t;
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
    // A kit check runs as `sh -c <check>`: `false` fails, every other command passes.
    exec: async (req) => {
      log.ran.push(req.args?.join(" ") ?? "");
      const failing = req.args?.[1] === "false";
      return ok(output(failing ? 1 : 0, "SECRET-STDOUT"));
    },
  };
  const file = (name: string, body: unknown) => {
    const path = join(home, name);
    writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
    return path;
  };
  return { home, deps, log, file };
}

test("import adds and replaces by name and keeps the other entries", async () => {
  const r = rig();
  const first = r.file("a.json", { environment: "e", resources: [entry("A"), entry("B")] });
  expect(await kitCommand(["import", "k", first], r.deps)).toBe(0);
  const second = r.file("b.json", {
    environment: "e",
    resources: [entry("C"), entry("A", "true", "new use")],
  });
  expect(await kitCommand(["import", "k", second], r.deps)).toBe(0);
  const kit = JSON.parse(readFileSync(kitPath(r.deps.env, "k"), "utf8"));
  expect(kit.resources.map((x: { name: string }) => x.name).sort()).toEqual(["A", "B", "C"]);
  expect(kit.resources.find((x: { name: string }) => x.name === "A").use).toBe("new use");
});

test("a malformed import names the entry and the field and writes nothing", async () => {
  const r = rig();
  const good = r.file("a.json", { environment: "e", resources: [entry("A")] });
  await kitCommand(["import", "k", good], r.deps);
  const before = readFileSync(kitPath(r.deps.env, "k"), "utf8");
  const cases: [unknown, string, string][] = [
    [{ environment: "e", resources: [{ check: "true" }] }, "entry 1", "name"],
    [{ environment: "e", resources: [entry("X"), entry("X")] }, "entry X", "name"],
    [{ environment: "e", resources: [{ ...entry("Y"), check: 5 }] }, "entry Y", "check"],
  ];
  for (const [body, who, field] of cases) {
    r.log.err = "";
    expect(await kitCommand(["import", "k", r.file("bad.json", body)], r.deps)).not.toBe(0);
    expect(r.log.err).toContain(who);
    expect(r.log.err).toContain(field);
    expect(readFileSync(kitPath(r.deps.env, "k"), "utf8")).toBe(before);
  }
});

const WITH_KIT = (repo: string) => ({
  connections: {},
  projects: { p: { repo, kit: "k" } },
});

test("doctor names the entry it cannot reach, notes an empty check, and prints no check output", async () => {
  const r = rig(WITH_KIT("/nonexistent"));
  const body = {
    environment: "e",
    resources: [entry("OKAY"), entry("BAD", "false"), entry("NOTE", "")],
  };
  await kitCommand(["import", "k", r.file("a.json", body)], r.deps);
  r.log.out = "";
  await doctorCommand([], r.deps);
  expect(r.log.out).toContain("FAIL kit k: BAD not reachable on hq");
  expect(r.log.out).toContain("note kit k: NOTE has no check");
  expect(r.log.out).not.toContain("OKAY not reachable");
  expect(r.log.out).not.toContain("SECRET-STDOUT");
});

test("doctor with every check passing prints the count", async () => {
  const r = rig(WITH_KIT("/nonexistent"));
  await kitCommand(
    ["import", "k", r.file("a.json", { environment: "e", resources: [entry("A"), entry("B")] })],
    r.deps,
  );
  r.log.out = "";
  await doctorCommand([], r.deps);
  expect(r.log.out).toContain("ok   kit k: 2 resources");
});

test("setup makes an empty kit, and leaves an existing kit as it is", async () => {
  const r = rig(WITH_KIT("/nonexistent"));
  await setupCommand(["--project", "p"], r.deps);
  expect(r.log.out).toContain("ok   kit k: 0 resources");
  expect(JSON.parse(readFileSync(kitPath(r.deps.env, "k"), "utf8")).resources).toEqual([]);
  await kitCommand(
    ["import", "k", r.file("a.json", { environment: "e", resources: [entry("BAD", "false")] })],
    r.deps,
  );
  const before = readFileSync(kitPath(r.deps.env, "k"), "utf8");
  r.log.out = "";
  await setupCommand(["--project", "p"], r.deps);
  expect(readFileSync(kitPath(r.deps.env, "k"), "utf8")).toBe(before);
  expect(r.log.out).toContain("FAIL kit k: BAD not reachable on hq");
  expect(existsSync(kitPath(r.deps.env, "k"))).toBe(true);
});

test("the setting is read for each project alone", () => {
  const config = {
    projects: { a: { repo: "r", tick: { preflight_all_paths: true } }, b: { repo: "r" } },
  };
  expect(preflightAllPaths(config, "a")).toBe(true);
  expect(preflightAllPaths(config, "b")).toBe(false);
  expect(preflightAllPaths(config, "missing")).toBe(false);
  expect(preflightAllPaths(config, null)).toBe(false);
});

test("a kit entry is read only for the caller's own project, and only with its setting on", async () => {
  const r = rig();
  await kitCommand(
    ["import", "k", r.file("a.json", { environment: "e", resources: [entry("A")] })],
    r.deps,
  );
  const config = {
    projects: {
      on: { repo: "r", kit: "k", tick: { preflight_all_paths: true } },
      off: { repo: "r", kit: "k" },
    },
  };
  expect(kitEntryFor(config, r.deps.env, "on", "A")?.kit).toBe("k");
  expect(kitEntryFor(config, r.deps.env, "off", "A")).toBeNull();
  expect(kitEntryFor(config, r.deps.env, null, "A")).toBeNull();
});
