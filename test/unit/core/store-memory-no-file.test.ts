import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("a store opened as :memory: leaves no file in the working directory", () => {
  const dir = tempDir();
  const before = process.cwd();
  process.chdir(dir);
  try {
    const opened = Store.open(":memory:", new FakeClock(1_000));
    expect(opened.ok).toBe(true);
    if (opened.ok) opened.value.close();
    expect(existsSync(join(dir, ":memory:"))).toBe(false);
  } finally {
    process.chdir(before);
  }
});
