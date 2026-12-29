import { describe, expect, test } from "bun:test";
import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writePollEnv } from "../../../src/cli/init-key.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { setPollEnvLogger, trackerKey } from "../../../src/trackers/key.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NAME = "STALE_TEST_KEY";

describe("poll env log", () => {
  test("a devd write and a foreign change are logged, never the value", () => {
    const home = tempDir();
    const logger = new MemoryLogger(new FakeClock(1000));
    setPollEnvLogger(logger);
    try {
      const path = join(home, "poll.env");
      writePollEnv(path, `${NAME}=secret-value\n`, NAME, "tl");
      writeFileSync(path, `${NAME}=other-secret\n`);
      utimesSync(path, new Date(5_000_000), new Date(5_000_000));
      const read = trackerKey({}, NAME, { kind: "env-or-poll", env: { DEVD_ROLE: "tl" }, home });
      expect(read.ok && read.value.value).toBe("other-secret");
      expect(logger.lines.map(({ at: _, ...l }) => l)).toEqual([
        { kind: "poll_env", op: "write", key: NAME, command: "init", role: "tl" },
        { kind: "poll_env", op: "changed", mtime_ms: 5_000_000 },
      ]);
      expect(JSON.stringify(logger.lines)).not.toContain("secret");
    } finally {
      setPollEnvLogger(undefined);
    }
  });
});
