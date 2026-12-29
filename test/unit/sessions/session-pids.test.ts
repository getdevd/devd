import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../../helpers/tmp.ts";

const SID = "00000000-0000-4000-8000-000000000001";
const UNIT = `devd-session-${SID}`;

function proc(entries: Record<string, { environ?: string; cgroup?: string }>): string {
  const dir = tempDir();
  for (const [pid, files] of Object.entries(entries)) {
    mkdirSync(join(dir, pid));
    writeFileSync(join(dir, pid, "environ"), files.environ ?? "");
    writeFileSync(join(dir, pid, "cgroup"), files.cgroup ?? "0::/user.slice\n");
  }
  return dir;
}

describe("the processes of a session", () => {
  test("found by the session id in the environment or by the unit's cgroup, no other", async () => {
    const mod = await import("../../../src/sessions/claude/live-scan.ts");
    expect(mod.sessionPids).toBeDefined();
    const procDir = proc({
      "11": { environ: `A=1\0DEVD_SESSION_ID=${SID}\0` },
      "12": { cgroup: `0::/user.slice/${UNIT}.service\n` },
      "13": { environ: "DEVD_SESSION_ID=other\0" },
      "14": { cgroup: `0::/user.slice/${UNIT}2.service\n` },
    });
    const found = mod.sessionPids({ procDir }, SID, UNIT);
    expect(found.ok && found.value.toSorted()).toEqual([11, 12]);
  });

  test("a process that refuses its environment is still found by its cgroup", async () => {
    const mod = await import("../../../src/sessions/claude/live-scan.ts");
    expect(mod.sessionPids).toBeDefined();
    const procDir = proc({ "21": { cgroup: `0::/user.slice/${UNIT}.service\n` } });
    let refused = 0;
    const readFile = (path: string): string => {
      if (path.endsWith("environ")) {
        refused++;
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      return readFileSync(path, "utf8");
    };
    const found = mod.sessionPids({ procDir, readFile }, SID, UNIT);
    expect(refused).toBe(1);
    expect(found.ok && found.value).toEqual([21]);
  });
});
