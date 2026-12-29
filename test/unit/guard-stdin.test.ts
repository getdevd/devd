import { expect, test } from "bun:test";
import { initIo } from "../../src/cli/init-linear.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { depsFor } from "../helpers/hq-world.ts";

test("a read of the real stdin rejects and names process.stdin", async () => {
  const deps = depsFor(
    { home: "/nonexistent", clock: new FakeClock(0), env: {} },
    () => {},
    () => {},
  );
  const io = initIo({ ...deps, initLinearIo: undefined });
  await expect(io.ask("Tracker: linear or file?")).rejects.toThrow("process.stdin");
});

test("process.stdin.isTTY is readable and false", () => {
  expect(process.stdin.isTTY).toBe(false);
});
