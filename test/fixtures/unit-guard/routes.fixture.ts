/**
 * Run only by test/integration/helpers/unit-guard.test.ts. Under the unit guard each
 * test takes one forbidden route and must throw the guard's error. Without the guard
 * each route really runs, and cleans up after itself so the run still ends.
 */
import { expect, test } from "bun:test";
// biome-ignore lint/style/noRestrictedImports: the route under test.
import * as childProcess from "node:child_process";
import * as dgram from "node:dgram";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import { startViaHelper } from "./helper.fixture-helper.ts";

/** The aliased route: the same function under another name. */
const start = childProcess.spawnSync;

const GUARD = /unit tests may not use/;

const ROUTES: Record<string, () => unknown> = {
  // biome-ignore lint/plugin: the route under test.
  "Bun.spawn": () => Bun.spawn(["true"]), // hygiene-allow direct-spawn: the route under test.
  // biome-ignore lint/plugin: the route under test.
  "Bun.spawnSync": () => Bun.spawnSync(["true"]), // hygiene-allow direct-spawn: the route under test.
  "Bun.$": () => Bun.$`true`.quiet(), // hygiene-allow direct-spawn: the route under test.
  // biome-ignore lint/plugin: the route under test.
  "Bun.sleep": () => Bun.sleep(1), // hygiene-allow timing: the route under test.
  // biome-ignore lint/plugin: the route under test.
  "Bun.sleepSync": () => Bun.sleepSync(1), // hygiene-allow timing: the route under test.
  fetch: () => fetch("http://127.0.0.1:9/"),
  // biome-ignore lint/style/noRestrictedGlobals: the route under test.
  setTimeout: () => clearTimeout(setTimeout(() => {}, 1)), // hygiene-allow timing: the route under test.
  // biome-ignore lint/style/noRestrictedGlobals: the route under test.
  setInterval: () => clearInterval(setInterval(() => {}, 1)), // hygiene-allow timing: the route under test.
  "Atomics.wait": () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1),
  Worker: () => new Worker("./nothing.ts").terminate(),
  "node:child_process (direct)": () => childProcess.spawnSync("true"),
  "node:child_process (aliased)": () => start("true"),
  "node:child_process (indirect, through a helper)": () => startViaHelper(),
  "node:net": () => net.createServer(),
  "node:http": () => http.createServer(),
  "node:https": () =>
    https
      .request("https://127.0.0.1:9/")
      .on("error", () => {})
      .destroy(),
  "node:dgram": () => dgram.createSocket("udp4").close(),
  "process.stdin": () => process.stdin.read(),
};

for (const [route, use] of Object.entries(ROUTES)) {
  test(`blocked: ${route}`, async () => {
    let value: unknown;
    expect(() => {
      value = use();
    }).toThrow(GUARD);
    // Not blocked: let what the route started finish, so the run still ends.
    if (value instanceof Promise) await value.catch(() => {});
  });
}
