/** The real `devd config set release.sync_machines` as a child process in a scratch DEVD_HOME. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../../src/core/config.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MAIN = join(import.meta.dir, "../../../src/cli/main.ts");

async function devd(home: string, value: string) {
  const res = await exec({
    cmd: process.execPath,
    args: [MAIN, "config", "set", "release.sync_machines", value],
    purpose: "test: devd config set release.sync_machines in a scratch home",
    // hygiene-allow real-deadline: the run ends in about a second; the deadline only cuts a hung child.
    timeoutMs: 20_000,
    cwd: home,
    env: childEnv(home, { DEVD_ROLE: "tl" }),
  });
  return { err: res.stderr, code: res.exitCode };
}

test("the real command writes a valid list and refuses an unknown name", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd", "locks"), { recursive: true });
  const file = join(home, ".devd", "config.json");
  const ssh = { host: "h", user: "u", key: "/k" };
  writeFileSync(
    file,
    JSON.stringify({ machines: { a: { slots: 1, ssh } }, projects: { devd: { repo: tempDir() } } }),
  );
  const before = readFileSync(file, "utf8");
  const refused = await devd(home, '["hq","nosuchmachine"]');
  console.log(`refused exit ${refused.code}: ${refused.err.trim()}`);
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain("nosuchmachine");
  expect(readFileSync(file, "utf8")).toBe(before);

  const good = await devd(home, '["hq","a"]');
  console.log(`valid exit ${good.code}`);
  expect(good.code).toBe(0);
  const loaded = loadConfig(file);
  expect(loaded.ok && loaded.value.release?.sync_machines).toEqual(["hq", "a"]);
}, 45_000);
