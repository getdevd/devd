import { spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";

/**
 * Records every read of the given files at the `node:fs` layer, whoever makes it. The
 * `require("node:fs")` object differs from the `node:fs` namespace, so both are watched.
 */
export function fileRecorder(paths: readonly string[]) {
  const wanted = new Set(paths.map((p) => resolve(p)));
  const seen: string[] = [];
  const note = (p: unknown) => {
    const path = typeof p === "string" ? resolve(p) : p instanceof URL ? resolve(p.pathname) : null;
    if (path !== null && wanted.has(path)) seen.push(path);
  };
  const load = createRequire(import.meta.url);
  const cjs: typeof fs = load("node:fs");
  const cjsp: typeof fsp = load("node:fs/promises");
  const spies = [
    ...[fs, cjs].flatMap((m) => [
      spyOn(m, "readFileSync"),
      spyOn(m, "openSync"),
      spyOn(m, "readFile"),
      spyOn(m, "createReadStream"),
    ]),
    ...[fsp, cjsp].flatMap((m) => [spyOn(m, "readFile"), spyOn(m, "open")]),
    spyOn(Bun, "file"),
  ];
  return {
    seen: () => {
      seen.length = 0;
      for (const spy of spies) for (const call of spy.mock.calls) note(call[0]);
      return [...seen];
    },
    restore: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

/**
 * Wraps an env map so that it lacks `name` and counts each lookup of it. A spread of the map
 * does not look up an absent name, so only a read by that name counts.
 */
export function keyLookups(name: string) {
  let count = 0;
  const wrap = (values: Record<string, string>): Record<string, string> => {
    const base: Record<string, string> = {};
    for (const [k, v] of Object.entries(values)) if (k !== name) base[k] = v;
    return new Proxy(base, {
      get(target, prop) {
        if (prop === name) count++;
        return typeof prop === "string" ? target[prop] : undefined;
      },
      has(target, prop) {
        if (prop === name) count++;
        return prop in target;
      },
    });
  };
  return { wrap, lookups: () => count };
}
