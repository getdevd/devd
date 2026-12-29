import { describe, expect, test } from "bun:test";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tempDir } from "../../helpers/tmp.ts";

function setup() {
  const dir = tempDir("base-nm-");
  const modules = join(dir, "modules");
  mkdirSync(modules);
  return { dir, modules, link: join(dir, "link") };
}

type Link = (modules: string, link: string) => boolean;

/** Loads the function inside the test, so a base without it fails by assertion. */
async function loadLink(): Promise<Link> {
  const mod: Record<string, unknown> = await import("../../../src/verify/verify.ts");
  const fn = mod.linkRootModules;
  expect(typeof fn).toBe("function");
  if (typeof fn !== "function") throw new Error("linkRootModules is missing");
  return (modules, link) => fn(modules, link) === true;
}

describe("linkRootModules", () => {
  test("links an existing modules dir to a missing link", async () => {
    const linkRootModules = await loadLink();
    const { modules, link } = setup();
    expect(linkRootModules(modules, link)).toBe(true);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(modules);
  });

  test("leaves a real directory at the link alone", async () => {
    const linkRootModules = await loadLink();
    const { modules, link } = setup();
    mkdirSync(link);
    writeFileSync(join(link, "tracked.json"), "{}");
    expect(linkRootModules(modules, link)).toBe(false);
    expect(lstatSync(link).isDirectory()).toBe(true);
    expect(readdirSync(link)).toEqual(["tracked.json"]);
  });

  test("creates nothing when modules is missing", async () => {
    const linkRootModules = await loadLink();
    const { dir, link } = setup();
    expect(linkRootModules(join(dir, "none"), link)).toBe(false);
    expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
  });

  test("leaves a dangling symlink at the link alone", async () => {
    const linkRootModules = await loadLink();
    const { dir, modules, link } = setup();
    symlinkSync(join(dir, "gone"), link);
    expect(linkRootModules(modules, link)).toBe(false);
    expect(readlinkSync(link)).toBe(join(dir, "gone"));
  });

  test("the base run links only through linkRootModules", async () => {
    const text = await Bun.file(join(import.meta.dir, "../../../src/verify/verify.ts")).text();
    const calls = text.match(/symlinkSync\(/g) ?? [];
    expect(calls).toHaveLength(1);
    const fn = text.slice(text.indexOf("export function linkRootModules"));
    expect(fn.slice(0, fn.indexOf("\n}\n"))).toContain("symlinkSync(");
    const start = text.indexOf("async function baseRun(");
    const base = text.slice(start, text.indexOf("\n}\n", start));
    expect(base).toContain("linkRootModules(");
  });
});
