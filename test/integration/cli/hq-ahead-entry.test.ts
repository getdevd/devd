import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_HQ_AHEAD_BEFORE_RUN } from "../../../src/cli/hq-ahead.ts";
import { LATEST_SCHEMA_VERSION } from "../../../src/core/store.ts";
import { HQ_PROTOCOL } from "../../../src/core/version.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MAIN = join(import.meta.dir, "../../../src/cli/main.ts");

/** A home whose `hq` is reached through a stub ssh that refuses as a newer HQ does. */
function newerHq(): { home: string; path: string } {
  const home = tempDir("hq-ahead-entry-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ hq: { host: "hq.tail.net", user: "dev", key: "/keys/id" } }),
  );
  const bin = join(home, "stub-bin");
  mkdirSync(bin);
  const refusal = `devd: refused: HQ speaks protocol ${HQ_PROTOCOL} schema ${LATEST_SCHEMA_VERSION + 1}; this caller sent protocol ${HQ_PROTOCOL} schema ${LATEST_SCHEMA_VERSION}; update devd on the older machine`;
  writeFileSync(
    join(bin, "ssh"),
    `#!/bin/sh\nprintf 'devd-remote-started\\n%s\\n' '${refusal}' >&2\nexit 8\n`,
  );
  chmodSync(join(bin, "ssh"), 0o755);
  return { home, path: `${bin}:/usr/bin:/bin` };
}

describe("the entry point after a command met a newer HQ", () => {
  test("it goes on to the wait: with the deadline past, exit 8 and the sync hint, not the router's exit", async () => {
    const { home, path } = newerHq();
    const run = await exec({
      cmd: process.execPath,
      args: [MAIN, "tell", "tl:p", "hi"],
      purpose: "test: devd tell against a newer HQ",
      // hygiene-allow real-deadline: the run ends in about a second; the deadline only cuts a hung child.
      timeoutMs: 20_000,
      cwd: home,
      // A deadline in the past: the wait gives up at once, so the test does not wait.
      env: childEnv(home, { PATH: path, DEVD_SESSION_ID: "s-entry", DEVD_SCHEMA_WAIT_UNTIL: "1" }),
    });
    expect(run.exitCode).not.toBe(EXIT_HQ_AHEAD_BEFORE_RUN);
    expect(run.exitCode).toBe(8);
    expect(run.stderr).toContain(`HQ speaks schema ${LATEST_SCHEMA_VERSION + 1}`);
    expect(run.stderr).toContain("did not change by the deadline");
    expect(run.stderr).toContain("devd machine sync");
  });
});
