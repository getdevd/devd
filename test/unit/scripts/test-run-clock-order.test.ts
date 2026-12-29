/**
 * A fake-clock gate case must run its integration files one at a time. With two at once,
 * c.test.ts moves the shared clock to 160 s before the gate reads the end of a.test.ts, and
 * a.test.ts shows a false overrun.
 */
import { expect, test } from "bun:test";

const load = async () =>
  (await import("../../helpers/file-jobs.ts").catch(() => null))?.fileJobsFor;

test("a case that injects a clock runs one integration file at a time", async () => {
  const fileJobsFor = await load();
  expect(fileJobsFor).toBeDefined();
  expect(fileJobsFor?.({ DEVD_TEST_RUN_CLOCK: "clock.sh" })).toEqual({
    DEVD_TEST_RUN_FILE_JOBS: "1",
  });
});

test("a case without a clock keeps the gate's own file limit", async () => {
  const fileJobsFor = await load();
  expect(fileJobsFor).toBeDefined();
  expect(fileJobsFor?.({})).toEqual({});
  expect(fileJobsFor?.(undefined)).toEqual({});
});
