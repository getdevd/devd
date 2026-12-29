import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadRepoConfig } from "../../../src/core/config.ts";
import { type Check, readCheck } from "../../../src/verify/verify.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Targeted = typeof import("../../../src/verify/targeted.ts");

/** Loads the module inside the test, so a base without it fails by assertion, not at load. */
async function targetedModule(): Promise<Targeted> {
  const mod: Targeted | null = await import("../../../src/verify/targeted.ts").catch(() => null);
  expect(mod?.checkTargeted).toBeDefined();
  expect(mod?.renderTargetedCmd).toBeDefined();
  if (mod === null) throw new Error("unreachable");
  return mod;
}

const fix = (targeted?: string[]): Check => ({
  class: "fix_check",
  fix: { command: ["t"], test_files: ["test/a.test.ts"] },
  ...(targeted === undefined ? {} : { targeted }),
});
const config = { verify: { targeted_cmd: "bun test {files}", test_globs: ["test/**/*.test.ts"] } };
const tree = ["test/a.test.ts", "test/b.test.ts", "src/x.ts"];

function kind(r: { ok: boolean; error?: { kind: string; path?: string } }) {
  return r.ok ? "ok" : r.error?.kind;
}

describe("renderTargetedCmd", () => {
  const nasty = [
    "a b.test.ts",
    `q"uote'.ts`,
    "semi;colon.ts",
    "$(x).ts",
    "back`tick`.ts",
    "new\nline.ts",
  ];

  test("each path is one argument, unquoted", async () => {
    const { renderTargetedCmd } = await targetedModule();
    const res = renderTargetedCmd("bun test --x {files} --y", nasty);
    expect(res).toEqual({ ok: true, value: ["bun", "test", "--x", ...nasty, "--y"] });
  });

  test("a template without a standalone {files} token is no-targeted-cmd", async () => {
    const { renderTargetedCmd } = await targetedModule();
    for (const t of ["bun test", "bun test x{files}", "bun test {files}x", "", "  "]) {
      expect(renderTargetedCmd(t, ["a"])).toEqual({
        ok: false,
        error: { kind: "no-targeted-cmd" },
      });
    }
  });
});

describe("checkTargeted", () => {
  test("a valid list passes", async () => {
    const { checkTargeted } = await targetedModule();
    expect(checkTargeted(fix(["test/a.test.ts", "test/b.test.ts"]), tree, config)).toEqual({
      ok: true,
      value: ["test/a.test.ts", "test/b.test.ts"],
    });
  });

  test("an empty or missing list is no-targeted-tests", async () => {
    const { checkTargeted } = await targetedModule();
    expect(kind(checkTargeted(fix([]), tree, config))).toBe("no-targeted-tests");
    expect(kind(checkTargeted(fix(), tree, config))).toBe("no-targeted-tests");
  });

  test("an absent path and a tracked non-test file are unknown-targeted-test", async () => {
    const { checkTargeted } = await targetedModule();
    const absent = checkTargeted(fix(["test/a.test.ts", "test/none.test.ts"]), tree, config);
    expect(absent).toEqual({
      ok: false,
      error: { kind: "unknown-targeted-test", path: "test/none.test.ts" },
    });
    const nonTest = checkTargeted(fix(["test/a.test.ts", "src/x.ts"]), tree, config);
    expect(nonTest).toEqual({
      ok: false,
      error: { kind: "unknown-targeted-test", path: "src/x.ts" },
    });
  });

  test("a fix_check test file missing from the list is fix-check-not-targeted", async () => {
    const { checkTargeted } = await targetedModule();
    expect(checkTargeted(fix(["test/b.test.ts"]), tree, config)).toEqual({
      ok: false,
      error: { kind: "fix-check-not-targeted", path: "test/a.test.ts" },
    });
  });

  test("missing test_globs or targeted_cmd is no-targeted-cmd", async () => {
    const { checkTargeted } = await targetedModule();
    const list = ["test/a.test.ts"];
    expect(kind(checkTargeted(fix(list), tree, {}))).toBe("no-targeted-cmd");
    expect(kind(checkTargeted(fix(list), tree, { verify: { targeted_cmd: "x {files}" } }))).toBe(
      "no-targeted-cmd",
    );
    expect(kind(checkTargeted(fix(list), tree, { verify: { test_globs: ["**"] } }))).toBe(
      "no-targeted-cmd",
    );
  });

  test("no_behaviour passes with no list and no config keys, and ignores a list", async () => {
    const { checkTargeted } = await targetedModule();
    const nb: Check = { class: "no_behaviour", reason: "docs" };
    expect(kind(checkTargeted(nb, tree, {}))).toBe("ok");
    expect(kind(checkTargeted({ ...nb, targeted: ["nope"] }, tree, config))).toBe("ok");
  });
});

describe("check file and repo config", () => {
  function check(json: unknown) {
    const path = join(tempDir(), "check.json");
    writeFileSync(path, JSON.stringify(json));
    return readCheck(path);
  }
  const fc = { command: ["t"], test_files: ["a.test.ts"] };

  test("targeted_tests loads with fix_check and with no_behaviour", async () => {
    const a = check({ fix_check: fc, targeted_tests: ["a.test.ts"] });
    expect(a.ok && a.value.targeted).toEqual(["a.test.ts"]);
    const b = check({ no_behaviour: "docs", targeted_tests: ["a.test.ts"] });
    expect(b.ok && b.value.targeted).toEqual(["a.test.ts"]);
  });

  test("a check file with neither still fails", async () => {
    expect(check({ targeted_tests: ["a.test.ts"] })).toEqual({
      ok: false,
      error: { kind: "no-check" },
    });
    expect(check({}).ok).toBe(false);
  });

  const repo = { lint: ["true"], test: ["true"], test_report: "junit.xml" };
  function load(extra: unknown) {
    const path = join(tempDir(), "config.json");
    writeFileSync(path, JSON.stringify({ ...repo, ...(extra ? { verify: extra } : {}) }));
    return loadRepoConfig(path);
  }

  test("the repo config keeps the three keys when set, and loads without them", async () => {
    const v = { targeted_cmd: "bun test {files}", e2e_cmd: "bun run e2e", test_globs: ["t/**"] };
    const res = load(v);
    expect(res.ok && res.value.verify).toMatchObject(v);
    const none = load(undefined);
    expect(none.ok && none.value.verify?.targeted_cmd).toBeUndefined();
    const some = load({ test_jobs: 2 });
    expect(some.ok && some.value.verify?.test_globs).toBeUndefined();
  });
});
