import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LinearId } from "../../../src/core/ids.ts";
import {
  claudeLaunch,
  ENGINEER_ENV_FILE,
  engineerEnvLoader,
} from "../../../src/sessions/claude/launch.ts";
import { macosLaunch } from "../../../src/sessions/macos/launch.ts";
import type { SessionSpec, SessionTarget } from "../../../src/sessions/runner.ts";
import { asUnitRuns } from "../../helpers/systemd.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";
const PATH = "/usr/bin:/bin";
const ENGINEER: SessionTarget = { role: "engineer", card: LinearId.parse("A-1") };
const TL: SessionTarget = { role: "tl", project: "p1" };
const EM: SessionTarget = { role: "em" };
const LOADER = engineerEnvLoader();

function spec(target: SessionTarget, over: Partial<SessionSpec> = {}): SessionSpec {
  return {
    target,
    cwd: "/repo",
    rolePromptFile: "/home/u/role.md",
    firstMessage: "Start.",
    env: { HOME: "/home/u", PATH },
    tools: { mcpServers: {}, allowedTools: [] },
    ...over,
  };
}

/** A temp HOME with `.devd`; `file` writes the engineer file with a mode. */
function home() {
  const dir = tempDir();
  mkdirSync(join(dir, ".devd"));
  const path = join(dir, ENGINEER_ENV_FILE);
  const file = (text: string, mode = 0o600) => {
    writeFileSync(path, text);
    chmodSync(path, mode);
  };
  return { dir, path, file };
}

describe("the launch plan", () => {
  const at = (args: readonly string[], word: string) => args.indexOf(word);

  for (const resume of [false, true]) {
    test(`linux engineer, resume ${resume}: loader after the secret loader, before env`, () => {
      const plan = claudeLaunch(spec(ENGINEER, { secret: "s3" }), {
        sessionId: ID,
        model: "m",
        resume,
        secretPath: "/run/secret",
      });
      const secret = at(plan.args, "devd-secret");
      const loader = at(plan.args, "devd-engineer-env");
      expect(secret).toBeGreaterThan(0);
      expect(asUnitRuns(plan.args.slice(loader - 3, loader + 2))).toEqual([...LOADER, "env"]);
      expect(loader - 3).toBe(secret + 2);
    });

    test(`macos engineer, resume ${resume}: loader before env and before the registration`, () => {
      const opts = { sessionId: ID, model: "m", resume, secretPath: "/run/secret" };
      const bare = macosLaunch(spec(ENGINEER, { secret: "s3" }), opts);
      const loader = at(bare.args, "devd-engineer-env");
      expect(bare.args.slice(loader - 3, loader + 2)).toEqual([...LOADER, "env"]);
      expect(loader - 3).toBe(at(bare.args, "devd-secret") + 2);

      const reg = macosLaunch(spec(ENGINEER, { secret: "s3" }), {
        ...opts,
        membersPath: "/locks/m",
      });
      const second = at(reg.args, "devd-engineer-env");
      expect(reg.args.slice(second - 3, second + 2)).toEqual([...LOADER, "sh"]);
      expect(at(reg.args, "devd-register")).toBe(second + 4);
      expect(second - 3).toBe(at(reg.args, "devd-secret") + 2);
    });

    test(`tl and em, resume ${resume}: no loader`, () => {
      for (const target of [TL, EM]) {
        const opts = { sessionId: ID, model: "m", resume };
        expect(claudeLaunch(spec(target), opts).args).not.toContain("devd-engineer-env");
        expect(macosLaunch(spec(target), opts).args).not.toContain("devd-engineer-env");
        expect(macosLaunch(spec(target), { ...opts, membersPath: "/locks/m" }).args).not.toContain(
          "devd-engineer-env",
        );
      }
    });
  }

  test("no value of the file is in the loader argv or in the plan", async () => {
    const h = home();
    h.file("ENGINEER_ENV_PROBE=sentinel-7f3a\n");
    const env = { HOME: h.dir, PATH };
    const plans = [
      claudeLaunch(spec(ENGINEER, { env }), { sessionId: ID, model: "m" }),
      macosLaunch(spec(ENGINEER, { env }), { sessionId: ID, model: "m" }),
    ];
    expect(JSON.stringify([LOADER, plans])).not.toContain("sentinel-7f3a");
  });
});
