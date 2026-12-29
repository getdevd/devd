import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { MIN_FREE_DISK_GIB, preflight } from "../../../src/sessions/preflight.ts";
import { fakeProbe, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const GIB = 2 ** 30;

/** A preflight on a missing repo: the machine checks still run. `free` is what the disk probe says. */
async function run(free: () => number | null) {
  const home = tempDir();
  const clock = new FakeClock(0);
  const asked: string[] = [];
  const failures = await preflight(
    join(home, "no-repo"),
    home,
    {
      clock,
      logger: new MemoryLogger(clock),
      env: { HOME: home, PATH: "/usr/bin" },
      which: whichAll,
      probe: fakeProbe({
        freeDiskBytes: (path) => {
          asked.push(path);
          return free();
        },
      }),
    },
    "engineer",
  );
  return { home, asked, disk: failures.filter((f) => f.check === "disk") };
}

describe("preflight disk check", () => {
  test("1 GiB free is one failure that names the free space and the limit", async () => {
    const r = await run(() => 1 * GIB);
    expect(MIN_FREE_DISK_GIB).toBe(2);
    expect(r.asked).toEqual([join(r.home, ".devd")]);
    expect(r.disk).toHaveLength(1);
    expect(r.disk[0]?.detail).toContain("has 1 GiB free");
    expect(r.disk[0]?.detail).toContain("needs 2 GiB");
    expect(r.disk[0]?.fix).not.toBe("");
  });

  test("a little under the limit is not rounded up to it", async () => {
    const r = await run(() => 2 * GIB - 1);
    expect(r.disk).toHaveLength(1);
    expect(r.disk[0]?.detail).toContain("has 1.9 GiB free");
  });

  for (const gib of [2, 50])
    test(`${gib} GiB free is no failure`, async () => {
      expect((await run(() => gib * GIB)).disk).toEqual([]);
    });

  const unread: [string, () => number | null][] = [
    ["answers null", () => null],
    [
      "throws",
      () => {
        throw new Error("ENOENT");
      },
    ],
    ["answers no number", () => Number.NaN],
  ];
  for (const [name, free] of unread)
    test(`a probe that ${name} is one failure: the free space could not be read`, async () => {
      const r = await run(free);
      expect(r.disk).toHaveLength(1);
      expect(r.disk[0]?.detail).toContain("could not be read");
    });
});
