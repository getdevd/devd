import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Runs `devd doctor --json` and the text report on a HOME made by `setup`. */
async function doctor(
  setup: (home: string, project: string) => void,
  env: Record<string, string> = {},
  /** The directory inside the project that doctor runs in. */
  sub = "",
) {
  const home = tempDir();
  const project = tempDir();
  mkdirSync(join(home, ".devd"));
  mkdirSync(join(project, ".claude"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ release: { plugin_id: "devd-next@devd-next" } }),
  );
  setup(home, project);
  const run = async (args: string[]) => {
    let out = "";
    const never = (what: string) => () => {
      throw new Error(`no ${what}`);
    };
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, PATH: "/usr/bin", ...env },
      cwd: join(project, sub),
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
      probe: fakeProbe(),
      version: TEST_VERSION,
      exec: async () => {
        throw new Error("doctor started a process");
      },
    };
    const code = await doctorCommand(args, deps);
    return { code, out };
  };
  const json = await run(["--json"]);
  const text = await run([]);
  return { code: json.code, report: JSON.parse(json.out), text: text.out };
}

const FIX_INSTALL = "claude plugin install devd-next@devd-next";
const FIX_ENABLE = "claude plugin enable devd-next@devd-next";

describe("devd doctor: hooks-loaded", () => {
  test("the plugin absent fails and names the install command", async () => {
    const r = await doctor((home) => writeClaudePlugins(home, { installed: false }));
    expect(r.report.hooks_loaded).toBe("fail");
    expect(r.report.ok).toBe(false);
    expect(r.code).toBe(1);
    expect(r.text).toContain(`FAIL hooks-loaded: the plugin devd-next@devd-next is not installed`);
    expect(r.text).toContain(`(fix: ${FIX_INSTALL})`);
  });

  test("no Claude config at all counts as absent", async () => {
    const r = await doctor(() => {});
    expect(r.report.hooks_loaded).toBe("fail");
    expect(r.text).toContain(`(fix: ${FIX_INSTALL})`);
  });

  test("the plugin present but disabled fails and names the enable command", async () => {
    const r = await doctor((home) => writeClaudePlugins(home, { enabled: false }));
    expect(r.report.hooks_loaded).toBe("fail");
    expect(r.code).toBe(1);
    expect(r.text).toContain("installed but not enabled");
    expect(r.text).toContain(`(fix: ${FIX_ENABLE})`);
  });

  test("the plugin installed but with no enabledPlugins entry fails", async () => {
    const r = await doctor((home) => {
      writeClaudePlugins(home);
      writeFileSync(join(home, ".claude", "settings.json"), "{}");
    });
    expect(r.report.hooks_loaded).toBe("fail");
    expect(r.text).toContain(`(fix: ${FIX_ENABLE})`);
  });

  test("the plugin installed and enabled passes", async () => {
    const r = await doctor((home) => writeClaudePlugins(home));
    expect(r.report.hooks_loaded).toBe("ok");
    expect(r.report.ok).toBe(true);
    expect(r.code).toBe(0);
    expect(r.text).toContain("ok   hooks loaded: plugin devd-next@devd-next is installed");
  });

  test("a project setting that disables the plugin beats the user setting", async () => {
    for (const file of ["settings.json", "settings.local.json"]) {
      const r = await doctor((home, project) => {
        writeClaudePlugins(home);
        writeFileSync(
          join(project, ".claude", file),
          JSON.stringify({ enabledPlugins: { "devd-next@devd-next": false } }),
        );
      });
      expect(r.report.hooks_loaded).toBe("fail");
      expect(r.text).toContain(`(fix: ${FIX_ENABLE})`);
    }
  });

  test("project settings are read from the root when doctor runs in a subdirectory", async () => {
    for (const file of ["settings.json", "settings.local.json"]) {
      const r = await doctor(
        (home, project) => {
          writeClaudePlugins(home);
          mkdirSync(join(project, ".git"));
          writeFileSync(
            join(project, ".claude", file),
            JSON.stringify({ enabledPlugins: { "devd-next@devd-next": false } }),
          );
          mkdirSync(join(project, "src", "deep"), { recursive: true });
        },
        {},
        join("src", "deep"),
      );
      expect(r.report.hooks_loaded).toBe("fail");
    }
  });

  test("a project setting that enables the plugin beats the user setting", async () => {
    const r = await doctor((home, project) => {
      writeClaudePlugins(home, { enabled: false });
      writeFileSync(
        join(project, ".claude", "settings.json"),
        JSON.stringify({ enabledPlugins: { "devd-next@devd-next": true } }),
      );
    });
    expect(r.report.hooks_loaded).toBe("ok");
  });

  test("the local project setting beats the shared project setting", async () => {
    const r = await doctor((home, project) => {
      writeClaudePlugins(home);
      writeFileSync(
        join(project, ".claude", "settings.json"),
        JSON.stringify({ enabledPlugins: { "devd-next@devd-next": true } }),
      );
      writeFileSync(
        join(project, ".claude", "settings.local.json"),
        JSON.stringify({ enabledPlugins: { "devd-next@devd-next": false } }),
      );
    });
    expect(r.report.hooks_loaded).toBe("fail");
  });

  test("a project setting that does not name the plugin leaves the user setting", async () => {
    const r = await doctor((home, project) => {
      writeClaudePlugins(home);
      writeFileSync(
        join(project, ".claude", "settings.json"),
        JSON.stringify({ enabledPlugins: { "other@market": false } }),
      );
    });
    expect(r.report.hooks_loaded).toBe("ok");
  });

  test("the old plugin id devd@devd-next does not count", async () => {
    const r = await doctor((home) => writeClaudePlugins(home, { plugin: "devd@devd-next" }));
    expect(r.report.hooks_loaded).toBe("fail");
  });

  test("the old system's devd@devd-marketplace does not count", async () => {
    const r = await doctor((home) => writeClaudePlugins(home, { plugin: "devd@devd-marketplace" }));
    expect(r.report.hooks_loaded).toBe("fail");
  });

  test("CLAUDE_CONFIG_DIR picks the config directory", async () => {
    const dir = tempDir();
    writeClaudePlugins(dir, { plugin: "devd-next@devd-next" });
    const r = await doctor(() => {}, { CLAUDE_CONFIG_DIR: join(dir, ".claude") });
    expect(r.report.hooks_loaded).toBe("ok");
  });

  test("with no plugin_id the check is skipped, counts ok and prints not set up", async () => {
    const r = await doctor((home) => writeFileSync(join(home, ".devd", "config.json"), "{}"));
    expect(r.report.hooks_loaded).toBe("ok");
    expect(r.report.not_set_up).toContain("plugin");
    expect(r.text).toContain("ok   plugin: not set up");
    expect(r.text).not.toContain("hooks loaded");
  });

  test("the configured plugin id decides the check and shows in the report", async () => {
    const config = (home: string) =>
      writeFileSync(
        join(home, ".devd", "config.json"),
        JSON.stringify({ release: { plugin_id: "other@market" } }),
      );
    const ok = await doctor((home) => {
      writeClaudePlugins(home, { plugin: "other@market" });
      config(home);
    });
    expect(ok.report.hooks_loaded).toBe("ok");
    expect(ok.report.hooks_plugin).toBe("other@market");
    expect(ok.report.not_set_up).not.toContain("plugin");
    expect(ok.text).toContain("ok   hooks loaded: plugin other@market is installed");
    const wrong = await doctor((home) => {
      writeClaudePlugins(home);
      config(home);
    });
    expect(wrong.report.hooks_loaded).toBe("fail");
    expect(wrong.text).toContain("claude plugin install other@market");
  });
});
