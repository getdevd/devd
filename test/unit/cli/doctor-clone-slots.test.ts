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

const m = (extra: Record<string, unknown>) => ({ m: { slots: 2, ssh: SSH, ...extra } });

describe("devd doctor: fewer clones than slots", () => {
  test("one clone can fill two worktree slots", async () => {
    const res = await doctor(m({ repos: { p: ["/r/p1"] } }));
    expect(res.out).not.toContain("never fill");
  });

  test("prints no such line for full clones, engineers false or no repos entry", async () => {
    for (const machines of [
      m({ repos: { p: ["/r/p1", "/r/p2"] } }),
      m({ engineers: false, repos: { p: ["/r/p1"] } }),
      m({}),
    ])
      expect((await doctor(machines)).out).not.toContain("never fill");
  });

  test("one or two clones give the same successful check", async () => {
    const warned = await doctor(m({ repos: { p: ["/r/p1"] } }));
    const full = await doctor(m({ repos: { p: ["/r/p1", "/r/p2"] } }));
    expect(warned.out).not.toContain("never fill");
    expect(full.code).toBe(0);
    expect(warned.code).toBe(full.code);
  });
});
