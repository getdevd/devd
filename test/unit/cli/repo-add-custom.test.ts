import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SIX = [
  "--setup",
  "make deps",
  "--lint",
  "make lint",
  "--test",
  "make test",
  "--test-report",
  "out/report.xml",
  "--targeted",
  "make test FILES={files}",
  "--test-glob",
  "**/*_test.go",
  "--test-glob",
  "t/*.t",
];

async function add(root: string, args: string[]) {
  const out: string[] = [];
  const errs: string[] = [];
  let gates = 0;
  const deps = {
    ...depsFor(
      { home: root, clock: new FakeClock() },
      (t) => out.push(t),
      (t) => errs.push(t),
    ),
    cwd: root,
    repoAdd: {
      isTTY: () => false,
      gate: async (_r: string, cfg: { test_report?: string | undefined }) => {
        gates++;
        mkdirSync(join(root, "out"), { recursive: true });
        mkdirSync(join(root, ".devd"), { recursive: true });
        writeFileSync(join(root, cfg.test_report ?? ""), "<testsuites/>");
        return { ok: true, detail: "" };
      },
    },
  };
  const mod = await import("../../../src/cli/repo-add.ts").catch(() => null);
  expect(mod?.repoCommand).toBeDefined();
  const code = await mod?.repoCommand(["add", root, "--default-branch", "main", ...args], deps);
  return { code: code ?? -1, err: errs.join(""), gates };
}
const cfgOf = (root: string) => join(root, ".devd", "config.json");
const without = (flag: string) => {
  const i = SIX.indexOf(flag);
  return SIX.filter((_, j) => j !== i && j !== i + 1);
};

describe("repo add: custom stack", () => {
  test("six flags write the config and run the gate once", async () => {
    const root = tempDir();
    const r = await add(root, SIX);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.gates).toBe(1);
    const cfg = JSON.parse(readFileSync(cfgOf(root), "utf8"));
    expect(cfg.setup).toEqual(["make", "deps"]);
    expect(cfg.lint).toEqual(["make", "lint"]);
    expect(cfg.test).toEqual(["make", "test"]);
    expect(cfg.test_report).toBe("out/report.xml");
    expect(cfg.verify).toEqual({
      targeted_cmd: "make test FILES={files}",
      test_globs: ["**/*_test.go", "t/*.t"],
    });
    expect(cfg.default_branch).toBe("main");
  });

  test("a missing flag names the first missing one and writes nothing", async () => {
    const root = tempDir();
    const r = await add(root, without("--test"));
    expect(r.code).toBe(1);
    expect(r.err).toBe("devd repo add: missing --test\n");
    expect(existsSync(cfgOf(root))).toBe(false);
    const both = await add(
      root,
      without("--test").filter((_, i, a) => a[i - 1] !== "--lint" && a[i] !== "--lint"),
    );
    expect(both.err).toBe("devd repo add: missing --lint\n");
  });

  test("no custom flag keeps the stack refusal", async () => {
    const root = tempDir();
    const r = await add(root, []);
    expect(r.code).toBe(1);
    expect(r.err).toContain("no package.json; only bun, npm and pnpm repos are supported");
  });

  test("a bun repo ignores the six flags", async () => {
    const root = tempDir();
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
    writeFileSync(join(root, "bun.lock"), "");
    const r = await add(root, SIX);
    expect(r.code).toBe(0);
    const cfg = JSON.parse(readFileSync(cfgOf(root), "utf8"));
    expect(cfg.test).toEqual(["bun", "test"]);
    expect(cfg.setup).toEqual(["bun", "install", "--frozen-lockfile"]);
  });
});
