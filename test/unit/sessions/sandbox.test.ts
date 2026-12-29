import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  describeWriteBoundary,
  type SandboxFinding,
  writeBoundary,
} from "../../../src/sessions/claude/sandbox.ts";
import { tempDir } from "../../helpers/tmp.ts";

const PASSED: SandboxFinding = {
  passed: true,
  settings: { sandbox: { enabled: true, filesystem: { denyWrite: ["~/.ssh"] } } },
};

function home(settings?: unknown): string {
  const dir = tempDir();
  mkdirSync(join(dir, ".claude"));
  if (settings !== undefined)
    writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify(settings));
  return dir;
}

describe("write boundary", () => {
  test("when the sandbox check did not pass, the path deny is the only boundary", () => {
    const b = writeBoundary({ passed: false }, { HOME: home() });
    expect(b).toEqual({ kind: "path-deny-only" });
    expect(describeWriteBoundary(b)).toBe(
      "Edit and Write path deny only (the Bash sandbox check did not pass)",
    );
  });

  test("when it passed, the machine needs every recorded setting", () => {
    expect(writeBoundary(PASSED, { HOME: home() }).kind).toBe("sandbox-missing");
    expect(writeBoundary(PASSED, { HOME: home({ sandbox: { enabled: true } }) }).kind).toBe(
      "sandbox-missing",
    );
    const full = {
      theme: "dark",
      sandbox: { enabled: true, filesystem: { denyWrite: ["~/.ssh"] } },
    };
    expect(writeBoundary(PASSED, { HOME: home(full) })).toEqual({ kind: "sandbox" });
  });

  test("CLAUDE_CONFIG_DIR moves the settings file", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "settings.json"), JSON.stringify(PASSED.passed ? PASSED.settings : {}));
    expect(writeBoundary(PASSED, { HOME: home(), CLAUDE_CONFIG_DIR: dir })).toEqual({
      kind: "sandbox",
    });
  });

  test("a settings file that is not JSON counts as missing", () => {
    const dir = home();
    writeFileSync(join(dir, ".claude", "settings.json"), "{");
    expect(writeBoundary(PASSED, { HOME: dir }).kind).toBe("sandbox-missing");
  });
});
