import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadRepoConfig } from "../../../src/core/config.ts";
import type { Check } from "../../../src/verify/verify.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const REPO = { lint: ["true"], test: ["true"], test_report: "junit.xml" };
const KEYS = { targeted_cmd: "bun test {files}", test_globs: ["test/**/*.test.ts"] };

function repo(files: Record<string, string>, config: object = REPO) {
  const root = tempDir();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const file = join(tempDir(), "config.json");
  writeFileSync(file, JSON.stringify(config));
  return { root, file };
}
const bunPkg = (test: string) => JSON.stringify({ scripts: { test } });

describe("default targeted keys", () => {
  test("a qualifying repo with both keys unset gets the defaults", () => {
    const r = repo({ "package.json": bunPkg("bun test --timeout 5"), "test/a.test.ts": "" });
    const loaded = loadRepoConfig(r.file, r.root);
    expect(loaded.ok && loaded.value.verify?.targeted_cmd).toBe(KEYS.targeted_cmd);
    expect(loaded.ok && loaded.value.verify?.test_globs).toEqual(KEYS.test_globs);
  });

  test("a repo that does not qualify gets none", () => {
    const cases: Record<string, Record<string, string>> = {
      "no package.json": { "test/a.test.ts": "" },
      "another tool": { "package.json": bunPkg("vitest"), "test/a.test.ts": "" },
      "tests outside test/": { "package.json": bunPkg("bun test"), "src/a.test.ts": "" },
    };
    for (const [name, files] of Object.entries(cases)) {
      const r = repo(files);
      const loaded = loadRepoConfig(r.file, r.root);
      expect([name, loaded.ok && loaded.value.verify?.targeted_cmd]).toEqual([name, undefined]);
      expect([name, loaded.ok && loaded.value.verify?.test_globs]).toEqual([name, undefined]);
    }
  });

  test("a key the user set blocks the default", () => {
    const r = repo(
      { "package.json": bunPkg("bun test"), "test/a.test.ts": "" },
      { ...REPO, verify: { targeted_cmd: "x {files}" } },
    );
    const loaded = loadRepoConfig(r.file, r.root);
    expect(loaded.ok && loaded.value.verify?.test_globs).toBeUndefined();
  });

  test("checkTargeted accepts a default-config repo and names the fix commands otherwise", async () => {
    const { checkTargeted } = await import("../../../src/verify/targeted.ts");
    const check: Check = {
      class: "fix_check",
      fix: { command: ["t"], test_files: ["test/a.test.ts"] },
      targeted: ["test/a.test.ts"],
    };
    const r = repo({ "package.json": bunPkg("bun test"), "test/a.test.ts": "" });
    const loaded = loadRepoConfig(r.file, r.root);
    if (!loaded.ok) throw new Error("load");
    expect(checkTargeted(check, ["test/a.test.ts"], loaded.value).ok).toBe(true);
    const bare = repo({});
    const none = loadRepoConfig(bare.file, bare.root);
    if (!none.ok) throw new Error("load");
    const res = checkTargeted(check, ["test/a.test.ts"], none.value);
    expect(res).toEqual({ ok: false, error: { kind: "no-targeted-cmd" } });
  });

  test("the targeted-invalid text names the exact config set commands", async () => {
    const mod = await import("../../../src/verify/verify.ts");
    const { describeVerifyError } = mod;
    const text = describeVerifyError({
      kind: "targeted-invalid",
      error: { kind: "no-targeted-cmd" },
    });
    expect(text).toContain(
      'devd config set --project <name> verify.targeted_cmd "bun test {files}"',
    );
    expect(text).toContain(`verify.test_globs '["test/**/*.test.ts"]'`);
    expect(text).toContain("arguments are split without shell expansion");
    expect(text).toContain("env VAR=x bun test {files}");
  });
});

describe("devd setup writes the targeted keys", () => {
  /** Runs `devd setup` on a repo that holds `files` and the repo config `config`. */
  function setUp(files: Record<string, string>, config: object = REPO) {
    const dir = repo(files).root;
    mkdirSync(join(dir, ".devd"));
    const file = join(dir, ".devd", "config.json");
    writeFileSync(file, JSON.stringify(config));
    const setup = () =>
      run(["setup", "--repo", dir], { home: homeWith({}), clock: new FakeClock(1), env: {} });
    return { run: setup, read: () => JSON.parse(readFileSync(file, "utf8")) };
  }

  test("devd setup on a fresh bun repo writes both keys and a second run changes nothing", async () => {
    const s = await setUp({ "package.json": bunPkg("bun test") });
    expect((await s.run()).code).toBe(0);
    const after = s.read();
    expect(after.verify).toEqual(KEYS);
    expect((await s.run()).code).toBe(0);
    expect(s.read()).toEqual(after);
  });

  test("values the user set to other text stay", async () => {
    const mine = { targeted_cmd: "my runner {files}", test_globs: ["spec/*.ts"] };
    const s = await setUp({ "package.json": bunPkg("bun test") }, { ...REPO, verify: mine });
    expect((await s.run()).code).toBe(0);
    expect(s.read().verify).toEqual(mine);
  });

  test("a repo that does not run bun test gets no keys", async () => {
    const s = await setUp({ "package.json": bunPkg("vitest") });
    expect((await s.run()).code).toBe(0);
    expect(s.read().verify).toBeUndefined();
  });
});
