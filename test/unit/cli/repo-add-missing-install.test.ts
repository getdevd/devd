import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultGate } from "../../../src/cli/repo-add.ts";

import { FakeClock } from "../../../src/core/clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const realSpawn: unknown = Reflect.get(Bun, "spawn");
afterEach(() => {
  Reflect.set(Bun, "spawn", realSpawn);
});

const empty = () =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.close();
    },
  });

/** Fakes every child: records the command names in order; a command in `failing` exits 1. */
function fakeSpawn(failing: readonly string[]): string[] {
  const calls: string[] = [];
  Reflect.set(Bun, "spawn", (argv: string[]) => {
    const name = argv[0] ?? "";
    calls.push(name);
    const code = failing.includes(name) ? 1 : 0;
    return {
      pid: 2_147_483_646,
      stdout: empty(),
      stderr: empty(),
      exited: Promise.resolve(code),
      exitCode: code,
      signalCode: null,
    };
  });
  return calls;
}

const cmd = (name: string): [string, ...string[]] => [name];
const config = {
  setup: cmd("fake-setup"),
  lint: cmd("fake-lint"),
  test: cmd("fake-test"),
  test_report: "r/t.xml",
  command_timeout_ms: 60_000,
};

function clone(withModules: boolean): string {
  const root = tempDir("repo-add-missing-install-");
  writeFileSync(join(root, "bun.lock"), "");
  mkdirSync(join(root, ".devd"));
  writeFileSync(join(root, ".devd", "setup-done"), "");
  if (withModules) mkdirSync(join(root, "node_modules"));
  return root;
}

test("a marker with no node_modules runs the setup once, before lint", async () => {
  const calls = fakeSpawn([]);
  const res = await defaultGate(clone(false), config, new FakeClock());
  expect(res.ok).toBe(true);
  expect(calls).toEqual(["fake-setup", "fake-lint", "fake-test"]);
});

test("a marker with node_modules runs no setup", async () => {
  const calls = fakeSpawn([]);
  const res = await defaultGate(clone(true), config, new FakeClock());
  expect(res.ok).toBe(true);
  expect(calls).toEqual(["fake-lint", "fake-test"]);
});

test("lint failing with no node_modules after setup names the missing install", async () => {
  fakeSpawn(["fake-lint"]);
  const res = await defaultGate(clone(false), config, new FakeClock());
  expect(res.ok).toBe(false);
  expect(res.detail).toContain("dependencies are not installed");
});
