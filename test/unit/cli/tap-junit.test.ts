import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { readJunit } from "../../../src/verify/junit.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function command() {
  const mod = await import("../../../src/cli/tap-junit.ts").catch(() => null);
  expect(mod?.tapJunitCommand).toBeDefined();
  if (!mod) throw new Error("no module");
  return mod.tapJunitCommand;
}

type Exec = NonNullable<CliDeps["exec"]>;

/** A fake process runner: the child prints `tap` and exits with `exitCode`. */
const child =
  (tap: string, exitCode: number): Exec =>
  async () =>
    ok({
      pid: 1,
      exitCode,
      signal: null,
      timedOut: false,
      stdout: tap,
      stderr: "",
      truncated: false,
      durationMs: 0,
    });

async function run(tap: string, childExit = 0, cmdArgs = ["npx", "ava", "--tap"]) {
  const dir = tempDir("tap-junit-");
  const out = join(dir, "r", "report.xml");
  const deps = {
    ...depsFor(
      { home: dir, clock: new FakeClock() },
      () => {},
      () => {},
    ),
    exec: child(tap, childExit),
  };
  const code = await (await command())(["--out", out, "--", ...cmdArgs], deps);
  return { code, xml: readFileSync(out, "utf8") };
}

const PASS = [
  "TAP version 13",
  "# test/retry.ts › retries",
  "ok 1 - test/retry.ts › retries",
  "ok 2 - test/retry.ts › skipped # SKIP",
  "not ok 3 - test/hooks.ts › a <b> & c",
  "  ---",
  "  ...",
  "1..3",
  "",
].join("\n");

describe("devd tap-junit", () => {
  test("one testcase per test, failure and skipped", async () => {
    const { code, xml } = await run(PASS);
    expect(code).toBe(1);
    expect(xml.match(/<testcase /g)?.length).toBe(3);
    expect(xml).toContain('<testcase name="test/retry.ts › retries"></testcase>');
    expect(xml).toContain('name="test/retry.ts › skipped"><skipped/>');
    expect(xml).toContain("<failure");
    const r = readJunit(xml);
    expect(r.ok && [...r.value.tests.keys()]).toEqual([
      "ava > test/retry.ts › retries",
      "ava > test/retry.ts › skipped",
      "ava > test/hooks.ts › a <b> & c",
    ]);
  });

  test("a full run keeps the stem prefix and a single-file run adds it", async () => {
    const full = await run("ok 1 - retry › title\n1..1\n");
    expect(full.xml).toContain('<testcase name="retry › title">');
    const one = await run("ok 1 - title\n1..1\n", 0, ["npx", "ava", "--tap", "test/retry.ts"]);
    expect(one.xml).toContain('<testcase name="retry › title">');
  });

  test("several test files keep the title; failures and skips keep their elements", async () => {
    const many = ["npx", "ava", "test/a.ts", "test/b.ts"];
    const r = await run("ok 1 - title\n1..1\n", 0, many);
    expect(r.xml).toContain('<testcase name="title">');
    const one = ["npx", "ava", "test/retry.ts"];
    const f = await run("not ok 1 - bad\nok 2 - s # SKIP\n1..2\n", 1, one);
    expect(f.xml).toContain('name="retry › bad"><failure');
    expect(f.xml).toContain('name="retry › s"><skipped/>');
  });

  test("a not ok line with a SKIP directive still fails", async () => {
    const { code, xml } = await run("not ok 1 - a › b # SKIP\n1..1\n");
    expect(code).toBe(1);
    expect(xml).toContain("<failure");
  });

  test("all passing exits 0", async () => {
    const { code, xml } = await run("TAP version 13\nok 1 - a › b\n1..1\n");
    expect(code).toBe(0);
    expect(xml).not.toContain("<failure");
  });

  test("a stream with no plan exits 1 with one error", async () => {
    const { code, xml } = await run("TAP version 13\nok 1 - a › b\n");
    expect(code).toBe(1);
    expect(xml.match(/<error /g)?.length).toBe(1);
  });

  test("a failing child exits non-zero", async () => {
    const { code } = await run("1..1\nok 1 - a\n", 3);
    expect(code).toBe(3);
  });

  test("no command is a usage error", async () => {
    const deps = depsFor(
      { home: tempDir("tap-junit-"), clock: new FakeClock() },
      () => {},
      () => {},
    );
    expect(await (await command())(["--out", "x"], deps)).toBe(2);
  });
});
