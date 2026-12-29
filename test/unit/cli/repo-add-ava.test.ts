import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps, RepoAddIo } from "../../../src/cli/deps.ts";
import { repoCommand } from "../../../src/cli/repo-add.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadRepoConfig } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { checkTargeted, renderTargetedCmd } from "../../../src/verify/targeted.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

function repo(pkg: unknown, lock = true) {
  const root = tempDir("repo-add-ava-");
  writeFileSync(join(root, "package.json"), JSON.stringify(pkg));
  if (lock) writeFileSync(join(root, "package-lock.json"), "");
  return root;
}

async function add(root: string) {
  const errs: string[] = [];
  const io: RepoAddIo = {
    isTTY: () => false,
    version: async (c) => (c === "node" ? "v20.1.0" : "10.2.0"),
    gate: async (_r, cfg) => {
      mkdirSync(join(root, ".devd"), { recursive: true });
      writeFileSync(join(root, cfg.test_report ?? ""), "<testsuites/>");
      return { ok: true, detail: "" };
    },
  };
  const deps = {
    ...depsFor(
      { home: root, clock: new FakeClock() },
      () => {},
      (t) => errs.push(t),
    ),
    cwd: root,
    repoAdd: io,
  };
  const code = await repoCommand(["add", root, "--default-branch", "main"], deps);
  return { code, err: errs.join("") };
}

const KY = {
  scripts: { build: "tsc", test: "npm run build && xo && ava" },
  devDependencies: { ava: "^6", xo: "^1", typescript: "^5" },
};
const TAP = "devd tap-junit --out .devd/test-report.xml -- npx ava --tap";

describe("repo add: npm and ava", () => {
  test("writes the six ava values", async () => {
    const root = repo(KY);
    expect((await add(root)).code).toBe(0);
    const cfg = JSON.parse(readFileSync(join(root, ".devd", "config.json"), "utf8"));
    expect(cfg.lint).toEqual(["npx", "xo"]);
    expect(cfg.setup).toEqual([
      "sh",
      "-c",
      "npm ci && npx playwright install chromium firefox webkit",
    ]);
    expect(cfg.test).toEqual([
      "sh",
      "-c",
      `npm run build && npx tsc --project tsconfig.test.json && ${TAP}`,
    ]);
    expect(cfg.test_report).toBe(".devd/test-report.xml");
    expect(cfg.verify).toEqual({ targeted_cmd: `${TAP} {files}`, test_globs: ["test/*.ts"] });
  });

  test("the targeted step keeps test/retry.ts and refuses test/helpers/index.ts", async () => {
    const root = repo(KY);
    await add(root);
    const loaded = loadRepoConfig(join(root, ".devd", "config.json"));
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const tracked = ["test/retry.ts", "test/helpers/index.ts"];
    const check = (path: string): Parameters<typeof checkTargeted>[0] => ({
      class: "fix_check",
      targeted: [path],
      fix: { test_files: [path] },
    });
    expect(checkTargeted(check("test/retry.ts"), tracked, loaded.value).ok).toBe(true);
    const refused = checkTargeted(check("test/helpers/index.ts"), tracked, loaded.value);
    expect(refused).toEqual({
      ok: false,
      error: { kind: "unknown-targeted-test", path: "test/helpers/index.ts" },
    });
    const cmd = renderTargetedCmd(loaded.value.verify?.targeted_cmd ?? "", ["test/retry.ts"]);
    // Run the rendered command with a fake ava that prints TAP for each file it is given.
    expect(cmd.ok).toBe(true);
    if (!cmd.ok) return;
    const rendered = cmd.value;
    const outFile = join(root, ".devd", "targeted.xml");
    expect(rendered.slice(0, 4)).toEqual(["devd", "tap-junit", "--out", ".devd/test-report.xml"]);
    const dash = rendered.indexOf("--");
    let seen: string[] = [];
    const exec: NonNullable<CliDeps["exec"]> = async (req) => {
      seen = [req.cmd, ...(req.args ?? [])];
      const files = (req.args ?? []).slice((req.args ?? []).indexOf("--tap") + 1);
      const stdout = `${files.map((f) => `ok 1 - ${f.replace(/^test\/|\.ts$/g, "")} › one`).join("\n")}\n1..${files.length}\n`;
      return ok({
        pid: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout,
        stderr: "",
        truncated: false,
        durationMs: 0,
      });
    };
    const deps = {
      ...depsFor(
        { home: root, clock: new FakeClock() },
        () => {},
        () => {},
      ),
      exec,
    };
    const mod = await import("../../../src/cli/tap-junit.ts").catch(() => null);
    expect(mod?.tapJunitCommand).toBeDefined();
    if (!mod) return;
    // Every argument after the rendered command's `--` goes to the runner, then to ava.
    const code = await mod.tapJunitCommand(["--out", outFile, ...rendered.slice(dash)], deps);
    expect(seen).toEqual(["npx", "ava", "--tap", "test/retry.ts"]);
    expect(code).toBe(0);
    const xml = readFileSync(outFile, "utf8");
    expect(xml.match(/<testcase /g)?.length).toBe(1);
    expect(xml).toContain("retry › one");
    expect(rendered.slice(-4)).toEqual(["npx", "ava", "--tap", "test/retry.ts"]);
  });

  test("no lockfile with package-lock=false uses npm install", async () => {
    const root = repo(KY, false);
    writeFileSync(join(root, ".npmrc"), "package-lock=false\n");
    expect((await add(root)).code).toBe(0);
    const cfg = JSON.parse(readFileSync(join(root, ".devd", "config.json"), "utf8"));
    expect(cfg.setup).toEqual([
      "sh",
      "-c",
      "npm install && npx playwright install chromium firefox webkit",
    ]);
  });

  test("no lockfile and no such setting is still refused", async () => {
    const root = repo(KY, false);
    const r = await add(root);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("no lockfile");
  });

  test("neither vitest nor ava is still refused", async () => {
    const root = repo({
      scripts: { lint: "x", test: "jest" },
      devDependencies: { jest: "1" },
    });
    const r = await add(root);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("test runner not supported yet: jest");
  });
});
