import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { run } from "../../../src/core/run.ts";
import { childEnv, recordChild, withPath } from "../../helpers/env.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

// One local `sh -c` stands in for the remote shell; it exits at once. The run() deadline
// below bounds a stall, and the test makes one call.
const SH_MS = 2_000;
setDefaultTimeout(SH_MS + 3_000);

const TEXT = `it's a "test" $(echo hi) ; ls -la\nsecond line`;

describe("a tell to HQ through the real ssh command builder", () => {
  test("the text reaches the remote devd as one argument, byte for byte", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ hq: { host: "hq.tail.net", user: "dev", key: "/keys/id" } }),
    );
    // The fake HQ devd writes each argument, ended by a NUL, to a file.
    const bin = tempDir();
    const seen = join(bin, "args.bin");
    writeFileSync(
      join(bin, "devd"),
      `#!/bin/sh\nprintf '%s\\0' "$@" > '${seen}'\nprintf 'queued\\n'\n`,
    );
    chmodSync(join(bin, "devd"), 0o755);
    const shellEnv = childEnv(home, { PATH: withPath(bin) });
    let out = "";
    const deps: CliDeps = {
      clock: new SupervisedClock(1_000),
      env: {
        HOME: home,
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_SESSION_ID: "sid-1",
        DEVD_ROLE: "engineer",
        DEVD_CARD: "MOX-1",
      },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: () => {},
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: () => {
        throw new Error("no verify results");
      },
      runner: () => {
        throw new Error("no session");
      },
      codeHost: () => {
        throw new Error("no code host");
      },
      git: () => {
        throw new Error("no git");
      },
      readStdin: async () => "",
      // `ssh` is replaced by a local shell that runs the command word ssh would send.
      exec: (req, d) => {
        const remote = req.args?.at(-1) ?? "";
        return run(
          { ...req, cmd: "sh", args: ["-c", remote], env: shellEnv, timeoutMs: SH_MS },
          { ...d, onSpawn: recordChild },
        );
      },
    };
    const code = await main(["tell", "tl:devd", TEXT], deps);
    expect(out).toBe("queued\n");
    expect(code).toBe(0);
    const args = readFileSync(seen, "utf8").split("\0");
    args.pop();
    expect(args).toEqual(["tell", "tl:devd", TEXT]);
  });
});
