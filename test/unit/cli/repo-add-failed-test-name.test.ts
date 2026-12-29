import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultGate } from "../../../src/cli/repo-add.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { GateConfig } from "../../../src/core/config.ts";
import { tempDir } from "../../helpers/tmp.ts";

const realSpawn: unknown = Reflect.get(Bun, "spawn");
afterEach(() => {
  Reflect.set(Bun, "spawn", realSpawn);
});

const stream = (text: string) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(text));
      c.close();
    },
  });

// A fake test step: it prints 200 lines (`mid` at line 30, 170 passing lines after it) and exits 1.
async function gate(mid: string) {
  const lines = [
    ...Array.from({ length: 29 }, (_, i) => `(pass) t${i + 1}`),
    mid,
    ...Array.from({ length: 170 }, (_, i) => `(pass) u${i + 1}`),
  ];
  Reflect.set(Bun, "spawn", (argv: string[]) => {
    const failing = argv[0] === "fake-test";
    return {
      pid: 2_147_483_646,
      stdout: stream(""),
      stderr: stream(failing ? lines.join("\n") : ""),
      exited: Promise.resolve(failing ? 1 : 0),
      exitCode: failing ? 1 : 0,
      signalCode: null,
    };
  });
  const root = tempDir("repo-add-failed-name-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(join(root, ".devd", "setup-done"), "");
  const config: GateConfig = {
    lint: ["fake-lint"],
    test: ["fake-test"],
    test_report: ".devd/test-report.xml",
    command_timeout_ms: 3000,
  };
  return defaultGate(root, config, new FakeClock());
}

describe("repo add gate failure text", () => {
  test("names a failed test far above the last 20 lines", async () => {
    const res = await gate("(fail) the named check [1ms]");
    expect(res.ok).toBe(false);
    expect(res.detail).toContain("the named check");
  });
  test("an output without a (fail) line keeps only the tail", async () => {
    const res = await gate("(pass) plain");
    const tail = Array.from({ length: 20 }, (_, i) => `(pass) u${151 + i}`).join("\n");
    expect(res.detail).toBe(`test exited with 1\n${tail}`);
  });
});
