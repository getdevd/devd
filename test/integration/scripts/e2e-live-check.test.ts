import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeBundle } from "../../../scripts/e2e/bundle.ts";
import { exec } from "../../helpers/cli.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(import.meta.dir, "../../../scripts/e2e/live-check.ts");

const PROV = { binary_sha256: "b", installer_sha256: "i", plugin_sha256: "p" };

async function runWith(pass: boolean) {
  const root = tempDir("live-check-");
  const bundleDir = join(root, "bundle");
  writeBundle(bundleDir, {
    machine: "m1",
    parts: { run: { run_id: "r1" }, session: { ids: ["s1"] } },
  });
  const reportPath = join(root, "report.json");
  writeFileSync(
    reportPath,
    JSON.stringify({ run_id: "r1", result: { pass }, provenance: PROV, sessions: ["s1"] }),
  );
  return await exec({
    cmd: process.execPath,
    args: [
      SCRIPT,
      reportPath,
      "--bundle",
      bundleDir,
      "--machine",
      "m1",
      "--run-id",
      "r1",
      "--binary-sha256",
      "b",
      "--installer-sha256",
      "i",
      "--plugin-sha256",
      "p",
    ],
    purpose: "live-check entry test",
    // hygiene-allow real-deadline: kill limit for a short bun child.
    timeoutMs: 10_000,
  });
}

describe("live-check as a process", () => {
  test("a passing pair exits 0 and prints ok", async () => {
    const o = await runWith(true);
    expect(o.exitCode).toBe(0);
    expect(o.stdout).toBe("ok\n");
  }, 15_000);

  test("a failed report exits 1", async () => {
    const o = await runWith(false);
    expect(o.exitCode).toBe(1);
    expect(o.stdout).toBe("fail: report failed\n");
  }, 15_000);
});
