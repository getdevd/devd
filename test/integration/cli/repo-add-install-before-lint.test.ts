import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultGate } from "../../../src/cli/repo-add.ts";
import { tempDir } from "../../helpers/tmp.ts";

const sh = (script: string): [string, ...string[]] => ["sh", "-c", script];
const base = {
  lint: sh("test -f node_modules/ok"),
  test: sh("mkdir -p r && : > r/t.xml"),
  test_report: "r/t.xml",
  command_timeout_ms: 60_000,
};

describe("defaultGate installs before lint", () => {
  test("an explicit setup runs before lint", async () => {
    const root = tempDir();
    const setup = sh("mkdir -p node_modules && : > node_modules/ok");
    const res = await defaultGate(root, { ...base, setup });
    expect(res).toEqual({ ok: true, detail: "" });
  });

  test("a failed install refuses with the install error and lint never runs", async () => {
    const root = tempDir();
    const lint = sh(": > lint-ran");
    const setup = sh("echo install-broke >&2; exit 3");
    const res = await defaultGate(root, { ...base, lint, setup });
    expect(res.ok).toBe(false);
    expect(res.detail).toContain("setup exited with 3");
    expect(res.detail).toContain("install-broke");
    expect(existsSync(join(root, "lint-ran"))).toBe(false);
  });

  test("no setup and no lockfile runs lint alone", async () => {
    const root = tempDir();
    const res = await defaultGate(root, base);
    expect(res.ok).toBe(false);
    expect(res.detail).toContain("lint exited with 1");
  });

  test("no setup in the config uses the bun default when bun.lock exists", async () => {
    const root = tempDir();
    writeFileSync(join(root, "bun.lock"), "{");
    const lint = sh(": > lint-ran");
    const res = await defaultGate(root, { ...base, lint });
    // The unreadable lockfile makes the default `bun install --frozen-lockfile` fail first.
    expect(res.ok).toBe(false);
    expect(res.detail).toContain("setup exited with");
    expect(existsSync(join(root, "lint-ran"))).toBe(false);
  });

  test("a passed install writes the marker and a failed one does not", async () => {
    const good = tempDir();
    await defaultGate(good, { ...base, setup: sh("mkdir -p node_modules && : > node_modules/ok") });
    expect(existsSync(join(good, ".devd", "setup-done"))).toBe(true);
    const bad = tempDir();
    await defaultGate(bad, { ...base, setup: sh("exit 3") });
    expect(existsSync(join(bad, ".devd", "setup-done"))).toBe(false);
  });

  test("a clone with the marker runs no second install", async () => {
    const root = tempDir();
    mkdirSync(join(root, ".devd"));
    writeFileSync(join(root, ".devd", "setup-done"), "");
    mkdirSync(join(root, "node_modules"));
    writeFileSync(join(root, "node_modules", "ok"), "");
    const res = await defaultGate(root, { ...base, setup: sh(": > install-ran") });
    expect(res).toEqual({ ok: true, detail: "" });
    expect(existsSync(join(root, "install-ran"))).toBe(false);
  });
});
