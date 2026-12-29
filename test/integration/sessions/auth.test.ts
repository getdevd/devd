import { describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryLogger } from "../../../src/core/log.ts";
import { claudeInstalled } from "../../../src/sessions/claude/auth.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** One stub child, then time to end and reap it and remove the temp dir. */
const BUDGET = 20_000;

/** A PATH holding only a `claude` that runs `body` as a shell script. */
function pathWith(body: string): { PATH: string } {
  const bin = tempDir();
  const stub = join(bin, "claude");
  writeFileSync(stub, `#!/bin/sh\n${body}\n`);
  chmodSync(stub, 0o755);
  return { PATH: bin };
}

function check(env: { PATH: string }): Promise<boolean> {
  const clock = new SupervisedClock(1_000_000);
  return claudeInstalled(env, { clock, logger: new MemoryLogger(clock) });
}

describe("claudeInstalled", () => {
  test(
    "true when claude --version exits 0 and prints a version",
    async () => {
      expect(await check(pathWith('[ "$1" = --version ] && echo "2.1.0 (Claude Code)"'))).toBe(
        true,
      );
    },
    BUDGET,
  );

  for (const { label, body } of [
    { label: "exits 1", body: "echo 2.1.0; exit 1" },
    { label: "prints nothing", body: "exit 0" },
    { label: "prints no version number", body: "echo wrapper" },
  ]) {
    test(
      `false when claude --version ${label}`,
      async () => {
        expect(await check(pathWith(body))).toBe(false);
      },
      BUDGET,
    );
  }

  test(
    "false when no claude is on PATH",
    async () => {
      expect(await check({ PATH: tempDir() })).toBe(false);
    },
    BUDGET,
  );
});
