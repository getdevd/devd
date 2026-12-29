import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { preflight } from "../../../src/sessions/preflight.ts";
import { fakeProviders } from "../../helpers/fake-provider.ts";
import { fakeTransport, ran } from "../../helpers/fake-transport.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The `cores` failures of an Engineer preflight on a probe with `cores` cores. */
async function coreChecks(cores: number, project: { min_engineer_cores?: number }) {
  const home = tempDir();
  const clock = new FakeClock(0);
  const failures = await preflight(
    join(home, "no-repo"),
    home,
    {
      clock,
      logger: new MemoryLogger(clock),
      env: { HOME: home, PATH: "/usr/bin" },
      which: whichAll,
      probe: fakeProbe({ cores }),
    },
    "engineer",
    project.min_engineer_cores,
  );
  return failures.filter((f) => f.check === "cores");
}

function configFile(projects: Record<string, unknown>): string {
  const home = tempDir();
  const path = join(home, "config.json");
  writeFileSync(path, JSON.stringify({ projects }));
  return path;
}

describe("min_engineer_cores", () => {
  test("a project with no setting admits 1 core and refuses 0 cores", async () => {
    expect(await coreChecks(1, {})).toEqual([]);
    expect((await coreChecks(0, {})).length).toBe(1);
  });

  test("a setting of 3 refuses 2 cores and admits 3 cores", async () => {
    expect((await coreChecks(2, { min_engineer_cores: 3 })).length).toBe(1);
    expect(await coreChecks(3, { min_engineer_cores: 3 })).toEqual([]);
  });

  test("the devd project's config value, loaded from a config file, refuses 3 cores", async () => {
    const loaded = loadConfig(configFile({ devd: { repo: "/r", min_engineer_cores: 4 } }));
    expect(loaded.ok).toBe(true);
    const min = loaded.ok ? loaded.value.projects?.devd?.min_engineer_cores : undefined;
    expect(min).toBe(4);
    expect((await coreChecks(3, { min_engineer_cores: min ?? 0 })).length).toBe(1);
  });

  test("a value of 0, -1 or 1.5 is refused at load, naming the key", () => {
    for (const bad of [0, -1, 1.5]) {
      const loaded = loadConfig(configFile({ p: { repo: "/r", min_engineer_cores: bad } }));
      expect(loaded.ok).toBe(false);
      expect(JSON.stringify(loaded)).toContain("min_engineer_cores");
    }
  });

  test("doctor --json shows each project's minimum and the machine's cores", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    writeClaudePlugins(home);
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        projects: {
          three: { repo: join(home, "a"), min_engineer_cores: 3 },
          unset: { repo: join(home, "b") },
        },
      }),
    );
    let out = "";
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
      err: () => {},
      which: (c) => (c === "devd" ? "/usr/bin/devd" : whichAll(c)),
      tracker: never("tracker"),
      reviewer: never("reviewer"),
      verifyResults: never("verify results"),
      runner: never("runner"),
      codeHost: never("code host"),
      git: never("git"),
      readStdin: async () => "",
      probe: fakeProbe({ cores: 5 }),
      version: TEST_VERSION,
      transport: fakeTransport([]),
      providers: fakeProviders({}).factory,
      exec: async () => ran(0, JSON.stringify({ Peer: {} })),
    };
    await doctorCommand(["--json"], deps);
    const report = JSON.parse(out);
    expect(report.cores).toBe(5);
    expect(report.projects.three.min_engineer_cores).toBe(3);
    expect(report.projects.unset.min_engineer_cores).toBe(1);
  });
});
