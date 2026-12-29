import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";

/** Loaded inside each test, so a base without the helper fails by assertion. */
const load = async () => {
  const mod: typeof import("../../helpers/budget.ts") | null = await import(
    "../../helpers/budget.ts"
  ).catch(() => null);
  expect(mod?.waitForChildStart).toBeDefined();
  if (mod === null) throw new Error("the helper did not load");
  return { headroom: mod.CHILD_START_HEADROOM_MS, wait: mod.waitForChildStart };
};

/** A fake child that reports started once the fake clock reaches `at`. */
const childStartingAt = (clock: FakeClock, at: number) => () => clock.now() >= at;

describe("waitForChildStart", () => {
  test("the headroom is 10 s", async () => {
    expect((await load()).headroom).toBe(10_000);
  });

  test("a child that starts after 5 s passes", async () => {
    const clock = new FakeClock();
    expect(await (await load()).wait(clock, childStartingAt(clock, 5_000))).toBe(true);
    expect(clock.now()).toBe(5_000);
  });

  test("a child that hangs fails at 10 s, not before", async () => {
    const clock = new FakeClock();
    expect(await (await load()).wait(clock, () => false)).toBe(false);
    expect(clock.now()).toBe(10_000);
  });

  test("a child that starts just before 10 s passes", async () => {
    const clock = new FakeClock();
    expect(await (await load()).wait(clock, childStartingAt(clock, 9_900))).toBe(true);
  });
});

describe("no 2 s child start-up timeout is left in the five listed files", () => {
  const root = join(import.meta.dir, "../../integration");
  const LISTED = [
    "cli/tl-wakes.test.ts",
    "cli/repeat-ask-binary.test.ts",
    "cli/hook-tl-git.test.ts",
    "sessions/resume-new-secret.test.ts",
    "core/run.test.ts",
  ];
  // A constant of any name, or a timeoutMs property, set to 2 s.
  const TWO_S = /(?:\bconst\s+\w+\s*=|\btimeoutMs\s*:)\s*2_?000\b/;

  test("no constant or timeoutMs of 2 s in a listed file", () => {
    const hits = LISTED.flatMap((f) =>
      readFileSync(join(root, f), "utf8")
        .split("\n")
        .filter((l) => TWO_S.test(l))
        .map((l) => `${f}: ${l.trim()}`),
    );
    expect(hits).toEqual([]);
  });

  test("each listed file takes its child timeout from the shared constant", () => {
    const missing = LISTED.filter(
      (f) => !/CHILD_MS\s*=\s*CHILD_START_HEADROOM_MS\b/.test(readFileSync(join(root, f), "utf8")),
    );
    expect(missing).toEqual([]);
  });

  // The runner test also sets deadlines of its own (0, 1 s, 5 s ...) to test the runner; the
  // other four files may use the bound constant only.
  const allowedValues = (f: string) =>
    f.endsWith("core/run.test.ts")
      ? ["CHILD_MS", "0", "1_000", "5_000", "10_000", "15_000"]
      : ["CHILD_MS"];

  test("every timeoutMs in a listed file is the bound constant, or a runner deadline in the runner test", () => {
    const odd = LISTED.flatMap((f) =>
      readFileSync(join(root, f), "utf8")
        .split("\n")
        .flatMap((l) =>
          // Each occurrence on a line is read on its own: its value runs to a comma, a brace or the end.
          [...l.matchAll(/\btimeoutMs\s*:\s*([^,}]*)/g)]
            .filter((m) => !allowedValues(f).includes((m[1] ?? "").trim()))
            .map((m) => `${f}: timeoutMs: ${(m[1] ?? "").trim()}`),
        ),
    );
    expect(odd).toEqual([]);
  });

  test("each listed file passes the bound constant as a child timeout", () => {
    const none = LISTED.filter(
      (f) => !/\btimeoutMs\s*:\s*CHILD_MS\s*(,|\}|$)/m.test(readFileSync(join(root, f), "utf8")),
    );
    expect(none).toEqual([]);
  });
});
