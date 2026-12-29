/**
 * install.sh tries the marketplace add up to three times and reports the reason of the
 * last failed try. The claude and sleep commands are stubs that log their calls: no
 * network, no real Claude, no real wait.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { install, type Machine, machine, smallBinary } from "../../helpers/install-machine.ts";

const VERSION = "1.2.3";
const OLD = "1.2.2";
const BUDGET_MS = 20_000;
const SOURCE = `example-handle2/devd-next#v${VERSION}`;

/**
 * A claude stub that starts with the OLD plugin. `adds` holds one shell line per add try;
 * a try past the end of the list passes. The sleep stub logs its argument.
 */
function stub(env: Machine, adds: string[]): { sleepLog: string } {
  const state = join(env.root, "plugin-version");
  const count = join(env.root, "add-count");
  const sleepLog = join(env.root, "sleep.log");
  writeFileSync(state, OLD);
  writeFileSync(count, "0");
  const tries = adds.map((line, i) => `    ${i + 1}) ${line} ;;`).join("\n");
  writeFileSync(
    join(env.bin, "claude"),
    `#!/bin/sh
[ "$1" = --version ] && { echo "2.1.0 (Claude Code)"; exit 0; }
printf '%s\\n' "$*" >> "${env.claudeLog}"
case "$1 $2 $3" in
  "plugin marketplace add")
    n=$(($(cat "${count}") + 1)); echo "$n" > "${count}"
    case "$n" in
${tries}
    esac
    exit 0 ;;
esac
case "$1 $2" in
  "plugin list")
    printf 'Installed plugins:\\n\\n  ❯ devd-next@devd-next\\n    Version: %s\\n    Scope: user\\n' "$(cat "${state}")" ;;
  "plugin update"|"plugin install") echo "${VERSION}" > "${state}" ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  writeFileSync(join(env.bin, "sleep"), `#!/bin/sh\nprintf '%s\\n' "$1" >> "${sleepLog}"\n`, {
    mode: 0o755,
  });
  return { sleepLog };
}

function lines(path: string): string[] {
  try {
    return readFileSync(path, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

const addCalls = (env: Machine) =>
  lines(env.claudeLog).filter((c) => c.startsWith("plugin marketplace add"));
const version = (env: Machine) => readFileSync(join(env.root, "plugin-version"), "utf8").trim();
const lastLine = (output: string) => output.split("\n").filter(Boolean).at(-1) ?? "";
/** The waits of the retry loop: the 0.1 s waits of the CLI probe are not counted. */
const waits = (path: string) => lines(path).filter((s) => s !== "0.1");
const FAIL = "exit 1";
const WAIT = { DEVD_MARKETPLACE_RETRY_WAIT: "7" };

describe("install.sh retries a failed marketplace add", () => {
  test(
    "one failure, then a pass: two add calls, one wait, the requested version",
    async () => {
      const env = machine(VERSION, smallBinary(VERSION));
      const { sleepLog } = stub(env, [FAIL]);
      const res = await install(env, VERSION, WAIT);
      expect(res.code).toBe(0);
      expect(addCalls(env)).toEqual(Array(2).fill(`plugin marketplace add ${SOURCE}`));
      expect(waits(sleepLog)).toEqual(["7"]);
      expect(version(env)).toBe(VERSION);
    },
    BUDGET_MS,
  );

  test(
    "two failures, then a pass: three add calls, two waits, the requested version",
    async () => {
      const env = machine(VERSION, smallBinary(VERSION));
      const { sleepLog } = stub(env, [FAIL, FAIL]);
      const res = await install(env, VERSION, WAIT);
      expect(res.code).toBe(0);
      expect(addCalls(env)).toHaveLength(3);
      expect(waits(sleepLog)).toEqual(["7", "7"]);
      expect(version(env)).toBe(VERSION);
    },
    BUDGET_MS,
  );

  test(
    "a pass at once: one add call and no wait",
    async () => {
      const env = machine(VERSION, smallBinary(VERSION));
      const { sleepLog } = stub(env, []);
      const res = await install(env, VERSION, WAIT);
      expect(res.code).toBe(0);
      expect(addCalls(env)).toHaveLength(1);
      expect(waits(sleepLog)).toEqual([]);
    },
    BUDGET_MS,
  );

  const reasonOn = (stream: string) =>
    test(
      `three failures: the last line names the reason the third try printed on ${stream}`,
      async () => {
        const env = machine(VERSION, smallBinary(VERSION));
        const to = stream === "stderr" ? " >&2" : "";
        const { sleepLog } = stub(env, [
          "echo err-one >&2; exit 1",
          "echo err-two >&2; exit 1",
          `printf 'fatal: unable to access\\n\\n\\n'${to}; exit 1`,
        ]);
        const res = await install(env, VERSION, WAIT);
        expect(res.code).not.toBe(0);
        expect(addCalls(env)).toHaveLength(3);
        expect(waits(sleepLog)).toEqual(["7", "7"]);
        const last = lastLine(res.output);
        expect(last).toContain(`could not add the marketplace ${SOURCE}`);
        expect(last).toContain("fatal: unable to access");
        expect(last).not.toContain("err-one");
        expect(last).not.toContain("err-two");
      },
      BUDGET_MS,
    );
  reasonOn("stdout");
  reasonOn("stderr");

  test(
    "three failures with no output: the last line ends with no output",
    async () => {
      const env = machine(VERSION, smallBinary(VERSION));
      stub(env, [FAIL, FAIL, FAIL]);
      const res = await install(env, VERSION, WAIT);
      expect(res.code).not.toBe(0);
      expect(lastLine(res.output).endsWith("no output")).toBe(true);
    },
    BUDGET_MS,
  );

  test(
    "the wait is 10 seconds when the variable is unset",
    async () => {
      const env = machine(VERSION, smallBinary(VERSION));
      const { sleepLog } = stub(env, [FAIL]);
      const res = await install(env, VERSION);
      expect(res.code).toBe(0);
      expect(waits(sleepLog)).toEqual(["10"]);
    },
    BUDGET_MS,
  );
});
