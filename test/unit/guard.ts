/**
 * Preloaded for the unit tier only (scripts/test-run.sh runs
 * `bun test --preload ./test/unit/guard.ts test/unit`). A unit test runs no process,
 * opens no socket, starts no thread and waits on no real time: each of those routes
 * throws here, naming itself, so a unit test that reaches one fails at once instead of
 * depending on the machine. Time comes from an injected clock (FakeClock).
 *
 * This is the only unit-tier file that imports the forbidden modules: it must, to
 * replace them (.dependency-cruiser.json exempts it).
 */
import { mock } from "bun:test";
// biome-ignore lint/style/noRestrictedImports: the guard imports it only to replace it.
import * as childProcess from "node:child_process";
import * as dgram from "node:dgram";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";

function forbidden(route: string): () => never {
  return () => {
    throw new Error(`unit tests may not use ${route}: move the test to test/integration`);
  };
}

/** A module whose every export throws when called or constructed. */
function blocked(name: string, real: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(real)) out[key] = forbidden(`${name} (${key})`);
  out.default = out;
  return out;
}

const MODULES: Record<string, object> = {
  "node:child_process": childProcess,
  "node:net": net,
  "node:http": http,
  "node:https": https,
  "node:dgram": dgram,
};
for (const [name, real] of Object.entries(MODULES)) {
  const replacement = blocked(name, real);
  mock.module(name, () => replacement);
  mock.module(name.slice("node:".length), () => replacement);
}

/** Bun's own functions are writable but not configurable: assigned, not redefined. */
function replace(target: object, key: string, route: string): void {
  if (!Reflect.set(target, key, forbidden(route))) throw new Error(`could not replace ${route}`);
}

for (const key of ["spawn", "spawnSync", "$", "sleep", "sleepSync"])
  replace(Bun, key, `Bun.${key}`);
for (const key of ["fetch", "setTimeout", "setInterval"]) replace(globalThis, key, key);
// Constructed with `new`, so a class whose constructor throws.
Reflect.set(
  globalThis,
  "Worker",
  class {
    constructor() {
      forbidden("Worker")();
    }
  },
);
replace(Atomics, "wait", "Atomics.wait");

// The real stdin: any use but the `isTTY` question (product code asks it before a prompt) throws.
const blockedStdin = new Proxy(
  {},
  {
    get(_target, key) {
      if (key === "isTTY") return false;
      return forbidden("process.stdin")();
    },
  },
);
Object.defineProperty(process, "stdin", { configurable: true, get: () => blockedStdin });
