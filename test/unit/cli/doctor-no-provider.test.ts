import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { fakeProviders } from "../../helpers/fake-provider.ts";
import { claudeRuns, fakeTransport, ran, workerReady } from "../../helpers/fake-transport.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SSH = { host: "vm.tail.net", user: "dev", key: "/keys/id" };
const prov = (instance: string) => ({
  kind: "gce",
  project: "p",
  zone: "z",
  instance,
  account: "a@b.c",
});
const WARN = /^warn machine (\w+): no provider/gm;

async function doctor(
  machines: Record<string, unknown> | undefined,
  args: string[] = [],
  breakTool = false,
) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeClaudePlugins(home);
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify(machines === undefined ? {} : { machines }),
  );
  let out = "";
  const never = (what: string) => () => {
    throw new Error(`no ${what}`);
  };
  const probes = Object.keys(machines ?? {})
    .filter((m) => m !== "hq")
    .flatMap((m) => [
      { machine: m, argv: ["true"], result: ran(0) },
      { machine: m, argv: ["command", "-v", "devd"], result: ran(0, "/usr/local/bin/devd\n") },
      { machine: m, argv: ["devd", "--version"], result: ran(0, `${TEST_VERSION}\n`) },
      claudeRuns(m),
      workerReady(m, TEST_VERSION),
    ]);
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, PATH: "/usr/bin" },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: (c) => (c === "devd" ? "/usr/bin/devd" : breakTool && c === "git" ? null : whichAll(c)),
    tracker: never("tracker"),
    reviewer: never("reviewer"),
    verifyResults: never("verify results"),
    runner: never("runner"),
    codeHost: never("code host"),
    git: never("git"),
    readStdin: async () => "",
    probe: fakeProbe(),
    version: TEST_VERSION,
    transport: fakeTransport(probes),
    providers: fakeProviders({ i1: "running" }).factory,
    exec: async () => ran(0, JSON.stringify({ Peer: {} })),
  };
  const code = await doctorCommand(args, deps);
  return { code, out };
}

const withA = { slots: 1, ssh: SSH, provider: prov("i1") };

describe("devd doctor: machines with no provider", () => {
  test("warns once for the machine without a provider, not hq or a provider machine", async () => {
    const machines = { hq: { slots: 4 }, a: withA, b: { slots: 1, ssh: SSH } };
    const json = await doctor(machines, ["--json"]);
    expect(JSON.parse(json.out).no_provider).toEqual(["b"]);
    const text = await doctor(machines);
    expect([...text.out.matchAll(WARN)].map((m) => m[1])).toEqual(["b"]);
    expect(text.out).toContain(
      "warn machine b: no provider, so devd never stops it when idle (fix: add a provider block for b to ~/.devd/config.json)\n",
    );
  });

  test("with every non-hq machine carrying a provider the list is empty and no line prints", async () => {
    const machines = { hq: { slots: 4 }, a: withA };
    expect(JSON.parse((await doctor(machines, ["--json"])).out).no_provider).toEqual([]);
    expect((await doctor(machines)).out).not.toContain("no provider");
  });

  test("a config with no machines key reports an empty list", async () => {
    const res = await doctor(undefined, ["--json"]);
    expect(JSON.parse(res.out).no_provider).toEqual([]);
  });

  test("the warning does not change the exit status", async () => {
    const healthy = { hq: { slots: 4 }, a: withA };
    const extra = { ...healthy, b: { slots: 1, ssh: SSH } };
    expect((await doctor(healthy)).code).toBe(0);
    expect((await doctor(extra)).code).toBe(0);
    expect((await doctor(extra, [], true)).code).toBe(1);
  });
});
