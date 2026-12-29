import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { realProbe } from "../../../src/cli/probe.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import type { MachineProbe } from "../../../src/sessions/machine.ts";
import { preflight } from "../../../src/sessions/preflight.ts";
import { fakeProbe, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** A preflight on a missing repo: the machine checks still run. `size` is what the stat probe says. */
async function run(home: string, size: number | null | "error", extra: Partial<MachineProbe> = {}) {
  const clock = new FakeClock(0);
  const logger = new MemoryLogger(clock);
  const probe = fakeProbe({
    credentialsSize: () => {
      if (size === "error") throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      return size;
    },
    ...extra,
  });
  const failures = await preflight(
    join(home, "no-repo"),
    home,
    {
      clock: new FakeClock(0),
      logger,
      env: { HOME: home, PATH: "/usr/bin" },
      which: whichAll,
      probe,
    },
    "engineer",
  );
  return { failures: failures.filter((f) => f.check === "credentials-size"), logger };
}

const stateOf = (home: string) => join(home, ".devd", "credentials-size");
const stored = (home: string) =>
  existsSync(stateOf(home)) ? readFileSync(stateOf(home), "utf8") : null;
function seed(home: string, text: string) {
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(stateOf(home), text);
}

describe("preflight credentials-size", () => {
  test("no stored size: no failure, the size is stored", async () => {
    const home = tempDir();
    expect((await run(home, 524)).failures).toEqual([]);
    expect(stored(home)).toBe("524");
  });

  test("an equal or smaller stored size: no failure, the size is stored", async () => {
    const home = tempDir();
    seed(home, "524");
    expect((await run(home, 524)).failures).toEqual([]);
    seed(home, "100");
    expect((await run(home, 524)).failures).toEqual([]);
    expect(stored(home)).toBe("524");
  });

  test("a shrink adds one failure, and the next preflight passes", async () => {
    const home = tempDir();
    seed(home, "524");
    const first = (await run(home, 295)).failures;
    expect(first).toHaveLength(1);
    expect(first[0]?.detail).toContain("524");
    expect(first[0]?.detail).toContain("295");
    expect(first[0]?.fix).toContain("claude auth login");
    expect(stored(home)).toBe("295");
    expect((await run(home, 295)).failures).toEqual([]);
  });

  test("no credentials file: no failure, the stored size stays", async () => {
    const home = tempDir();
    seed(home, "524");
    expect((await run(home, null)).failures).toEqual([]);
    expect(stored(home)).toBe("524");
  });

  test("the real probe only stats: the file keeps its bytes and its time", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".claude"));
    const file = join(home, ".claude", ".credentials.json");
    writeFileSync(file, "x".repeat(295));
    utimesSync(file, 1_000, 2_000);
    const before = { bytes: readFileSync(file), mtime: statSync(file).mtimeMs };
    seed(home, "524");
    const res = await run(home, 0, { credentialsSize: realProbe.credentialsSize });
    expect(res.failures).toHaveLength(1);
    expect(res.failures[0]?.detail).toContain("295");
    expect(readFileSync(file).equals(before.bytes)).toBe(true);
    expect(statSync(file).mtimeMs).toBe(before.mtime);
    // The probe has one method for the file: a size or null.
    expect(Object.keys(fakeProbe()).filter((k) => /read|write/i.test(k))).toEqual([]);
  });

  test("the stored size survives a fresh preflight; devd homes are independent", async () => {
    const a = tempDir();
    const b = tempDir();
    await run(a, 524);
    await run(b, 300);
    expect((await run(a, 295)).failures).toHaveLength(1);
    // The shrink in A leaves B's baseline alone and adds no failure for B's unchanged size.
    expect(stored(a)).toBe("295");
    expect(stored(b)).toBe("300");
    expect((await run(b, 300)).failures).toEqual([]);
    expect((await run(b, 295)).failures).toHaveLength(1);
  });

  test("a stat error adds no failure and keeps the state file", async () => {
    const home = tempDir();
    seed(home, "524");
    expect((await run(home, "error")).failures).toEqual([]);
    expect(stored(home)).toBe("524");
  });

  test("a state file that is not one whole number is overwritten", async () => {
    const home = tempDir();
    seed(home, "524 bytes");
    expect((await run(home, 295)).failures).toEqual([]);
    expect(stored(home)).toBe("295");
  });

  test("a state file that cannot be written: no failure, no throw, one log line", async () => {
    const home = tempDir();
    // A directory at the state-file path fails the write whoever runs the test.
    mkdirSync(stateOf(home), { recursive: true });
    const res = await run(home, 295);
    expect(res.failures).toEqual([]);
    const lines = res.logger.lines.filter(
      (l) => l.kind === "message" && l.text.includes(stateOf(home)),
    );
    expect(lines).toHaveLength(1);
  });
});
