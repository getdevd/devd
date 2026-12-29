/** The real `devd config set design_doc` as a child process in a scratch DEVD_HOME. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../../src/core/config.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MAIN = join(import.meta.dir, "../../../src/cli/main.ts");
const STATES = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };

async function devd(home: string, value: string) {
  const res = await exec({
    cmd: process.execPath,
    args: [MAIN, "config", "set", "design_doc", value],
    purpose: "test: devd config set design_doc in a scratch home",
    // hygiene-allow real-deadline: the run ends in about a second; the deadline only cuts a hung child.
    timeoutMs: 20_000,
    cwd: home,
    env: childEnv(home, { DEVD_ROLE: "tl" }),
  });
  return { err: res.stderr, code: res.exitCode };
}

test("the real command writes a valid design_doc and refuses an unknown connection", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd", "locks"), { recursive: true });
  const file = join(home, ".devd", "config.json");
  writeFileSync(
    file,
    JSON.stringify({
      connections: {
        personal: {
          kind: "linear",
          workspace: "w",
          team: "MOX",
          api_key_env: "K1",
          states: STATES,
        },
      },
      projects: { devd: { repo: tempDir(), connection: "personal" } },
    }),
  );
  const bad = readFileSync(file, "utf8");
  const refused = await devd(home, '{"id":"x","connection":"nosuch"}');
  console.log(`refused exit ${refused.code}: ${refused.err.trim()}`);
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain("nosuch");
  expect(readFileSync(file, "utf8")).toBe(bad);

  const good = await devd(home, '{"id":"d1","connection":"personal"}');
  console.log(`valid exit ${good.code}`);
  expect(good.code).toBe(0);
  const loaded = loadConfig(file);
  expect(loaded.ok && loaded.value.design_doc).toEqual({ id: "d1", connection: "personal" });
}, 45_000);
