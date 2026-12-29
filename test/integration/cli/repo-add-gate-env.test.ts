import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultGate } from "../../../src/cli/repo-add.ts";
import { loadRepoConfig } from "../../../src/core/config.ts";
import { tempDir } from "../../helpers/tmp.ts";

function gate(root: string, test: [string, ...string[]]) {
  const path = join(root, ".devd", "config.json");
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      lint: ["true"],
      test: ["true"],
      setup: ["true"],
      test_report: "r.xml",
      default_branch: "trunk",
    }),
  );
  const loaded = loadRepoConfig(path);
  if (!loaded.ok) throw new Error("config");
  return defaultGate(root, { ...loaded.value, test, test_report: ".devd/r.xml" });
}

const GUARD: [string, ...string[]] = ["sh", "-c", 'set -u; : "$DEVD_PORT_BASE"'];

test("the test command sees DEVD_PORT_BASE and TMPDIR of the gate's environment", async () => {
  const root = tempDir();
  mkdirSync(join(root, ".devd"), { recursive: true });
  const prev = { port: process.env.DEVD_PORT_BASE, tmp: process.env.TMPDIR };
  process.env.DEVD_PORT_BASE = "20300";
  process.env.TMPDIR = "/gates/devd-gate-x";
  try {
    const out = join(root, "seen.txt");
    const res = await gate(root, ["sh", "-c", `echo "$DEVD_PORT_BASE $TMPDIR" > ${out}`]);
    expect(res.ok).toBe(true);
    expect(readFileSync(out, "utf8").trim()).toBe("20300 /gates/devd-gate-x");
    expect((await gate(root, GUARD)).ok).toBe(true);
    delete process.env.DEVD_PORT_BASE;
    expect((await gate(root, GUARD)).ok).toBe(false);
  } finally {
    if (prev.port === undefined) delete process.env.DEVD_PORT_BASE;
    else process.env.DEVD_PORT_BASE = prev.port;
    if (prev.tmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prev.tmp;
  }
});
