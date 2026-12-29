import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RepoAddIo } from "../../../src/cli/deps.ts";
import { repoCommand } from "../../../src/cli/repo-add.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { GateConfig } from "../../../src/core/config.ts";
import { loadRepoConfig } from "../../../src/core/config.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Pm = "npm" | "pnpm" | "bun";
const LOCK: Record<Pm, string> = {
  npm: "package-lock.json",
  pnpm: "pnpm-lock.yaml",
  bun: "bun.lock",
};
const FLAGS = [
  "--setup",
  "make setup",
  "--lint",
  "make lint",
  "--test",
  "make test",
  "--test-report",
  "r.xml",
  "--targeted",
  "make t {files}",
  "--test-glob",
  "t/*.x",
];

function repo(pm: Pm, pkg: unknown, files: Record<string, string> = {}) {
  const root = tempDir("repo-add-build-only-");
  writeFileSync(join(root, "package.json"), JSON.stringify(pkg));
  writeFileSync(join(root, LOCK[pm]), "");
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(join(root, f, ".."), { recursive: true });
    writeFileSync(join(root, f), body);
  }
  return root;
}

async function add(root: string, extra: string[] = [], io: RepoAddIo = {}) {
  const out: string[] = [];
  const errs: string[] = [];
  const deps = {
    ...depsFor(
      { home: root, clock: new FakeClock() },
      (t) => out.push(t),
      (t) => errs.push(t),
    ),
    cwd: root,
    repoAdd: {
      isTTY: () => false,
      version: async (c: string) => (c === "node" ? "v20.1.0" : "10.2.0"),
      gate: async (r: string, cfg: GateConfig) => {
        if (cfg.test_report !== undefined) {
          mkdirSync(join(r, ".devd"), { recursive: true });
          writeFileSync(join(r, cfg.test_report), "<testsuites/>");
        }
        return { ok: true, detail: "" };
      },
      ...io,
    },
  };
  const code = await repoCommand(["add", root, "--default-branch", "main", ...extra], deps);
  const path = join(root, ".devd", "config.json");
  const config: Record<string, unknown> | null = (await Bun.file(path).exists())
    ? await Bun.file(path).json()
    : null;
  return { code, out: out.join(""), err: errs.join(""), config, path };
}

const NO_RUNNER = { scripts: { build: "tsc", lint: "eslint ." } };

describe("repo add: build-only", () => {
  test("an npm repo with build and lint scripts and no runner gets build_only", async () => {
    const root = repo("npm", NO_RUNNER);
    const r = await add(root);
    expect(r.code).toBe(0);
    expect(r.config).toMatchObject({
      build_only: ["npm", "run", "build"],
      lint: ["npm", "run", "lint"],
      setup: ["npm", "ci"],
    });
    expect(r.config).not.toHaveProperty("test");
    expect(r.config).not.toHaveProperty("test_report");
    expect(r.config).not.toHaveProperty("verify");
    expect(loadRepoConfig(r.path).ok).toBe(true);
  });

  test("pnpm and bun get their own build command; bun with a test file or script keeps today's config", async () => {
    const pnpm = await add(repo("pnpm", NO_RUNNER));
    expect(pnpm.config?.build_only).toEqual(["pnpm", "run", "build"]);
    const bun = await add(repo("bun", NO_RUNNER));
    expect(bun.config?.build_only).toEqual(["bun", "run", "build"]);
    const none = await add(repo("bun", { scripts: { lint: "x" } }));
    expect(none.code).toBe(1);
    expect(none.err).toContain("test runner not supported yet: none");
    const script = await add(repo("bun", { scripts: { build: "x", test: "bun test" } }));
    expect(script.config).toMatchObject({ test: ["bun", "test"] });
    expect(script.config).not.toHaveProperty("build_only");
    const file = await add(repo("bun", NO_RUNNER, { "src/math.test.ts": "" }));
    expect(file.config).toMatchObject({ test: ["bun", "test"] });
    expect(file.config).not.toHaveProperty("build_only");
    const inModules = await add(repo("bun", NO_RUNNER, { "node_modules/x/a.test.ts": "" }));
    expect(inModules.config?.build_only).toEqual(["bun", "run", "build"]);
  });

  test("lint falls back to the build command; refusals of supported runners stay", async () => {
    const noLint = await add(repo("npm", { scripts: { build: "tsc" } }));
    expect(noLint.config?.lint).toEqual(["npm", "run", "build"]);
    const noBuild = await add(repo("npm", { scripts: { lint: "x", test: "jest" } }));
    expect(noBuild.err).toContain("test runner not supported yet: jest");
    const vitest = await add(
      repo("npm", { scripts: { build: "x" }, devDependencies: { vitest: "1" } }),
    );
    expect(vitest.err).toContain("no lint script");
    const ava = await add(
      repo("npm", { scripts: { build: "x" }, devDependencies: { ava: "1", xo: "1" } }),
    );
    expect(ava.config?.lint).toEqual(["npx", "xo"]);
    expect(ava.config).not.toHaveProperty("build_only");
  });

  test("custom flags: npm falls to the custom config, bun keeps the bun config", async () => {
    const jest = { scripts: { build: "x", test: "jest" }, devDependencies: { jest: "1" } };
    const flagged = await add(repo("npm", jest), FLAGS);
    expect(flagged.config).toMatchObject({ test: ["make", "test"], lint: ["make", "lint"] });
    expect(flagged.config).not.toHaveProperty("build_only");
    expect((await add(repo("npm", jest))).config?.build_only).toEqual(["npm", "run", "build"]);
    const bun = await add(repo("bun", NO_RUNNER), FLAGS);
    expect(bun.config).toMatchObject({ test: ["bun", "test"] });
    expect(bun.config).not.toHaveProperty("build_only");
  });

  test("the gate gets no test, no report is read, and a failing gate exits 1", async () => {
    let seen: GateConfig | null = null;
    const ok = await add(repo("npm", NO_RUNNER), [], {
      gate: async (_r, cfg) => {
        seen = cfg;
        return { ok: true, detail: "" };
      },
    });
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("repo add: gate pass");
    expect(seen).not.toBeNull();
    expect(seen).not.toHaveProperty("test");
    expect(seen).toMatchObject({ build_only: ["npm", "run", "build"] });
    const bad = await add(repo("npm", NO_RUNNER), [], {
      gate: async () => ({ ok: false, detail: "red" }),
    });
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("repo add: gate fail");
  });
});
