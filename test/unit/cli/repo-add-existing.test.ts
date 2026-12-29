import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RepoAddIo } from "../../../src/cli/deps.ts";
import { repoCommand } from "../../../src/cli/repo-add.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { devdHome } from "../../../src/core/config.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CONFIG = {
  lint: ["sh", "-c", "true"],
  test: ["sh", "-c", "exit 0"],
  test_report: ".devd/test-report.json",
  default_branch: "main",
};

function repoWith(config: string, bun = false) {
  const root = tempDir();
  mkdirSync(join(root, ".devd"));
  writeFileSync(join(root, ".devd", "config.json"), config);
  if (bun) {
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
    writeFileSync(join(root, "bun.lock"), "");
  }
  return root;
}

async function add(root: string, args: string[], io: RepoAddIo = {}) {
  const home = tempDir();
  const out: string[] = [];
  const errs: string[] = [];
  const deps = {
    ...depsFor(
      { home, clock: new FakeClock() },
      (t) => out.push(t),
      (t) => errs.push(t),
    ),
    cwd: root,
    repoAdd: { isTTY: () => false, ...io },
  };
  const code = await repoCommand(["add", root, ...args], deps);
  const file = join(devdHome(deps.env), "config.json");
  const global = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  return { code, out: out.join(""), err: errs.join(""), global };
}

type GateSeen = {
  lint?: readonly string[] | undefined;
  test?: readonly string[] | undefined;
  test_report?: string | undefined;
};

const passes =
  (root: string, seen: GateSeen[] = [], ok = true) =>
  async (_r: string, cfg: GateSeen) => {
    seen.push({ lint: cfg.lint, test: cfg.test, test_report: cfg.test_report });
    mkdirSync(join(root, ".devd"), { recursive: true });
    writeFileSync(join(root, cfg.test_report ?? ""), "<testsuites/>");
    return { ok, detail: "boom" };
  };

describe("devd repo add with an existing config", () => {
  for (const bun of [false, true]) {
    test(`uses a valid config as it is (bun repo: ${bun})`, async () => {
      const text = `${JSON.stringify(CONFIG, null, 1)}\n`;
      const root = repoWith(text, bun);
      const seen: GateSeen[] = [];
      const r = await add(root, ["--project", "P"], { gate: passes(root, seen) });
      expect(r.code).toBe(0);
      expect(readFileSync(join(root, ".devd", "config.json"), "utf8")).toBe(text);
      expect(seen).toEqual([
        {
          lint: ["sh", "-c", "true"],
          test: ["sh", "-c", "exit 0"],
          test_report: ".devd/test-report.json",
        },
      ]);
      expect(r.out).toContain("existing config");
      expect(r.global.projects.P.repo).toBe(root);
      expect(r.global.tick.auto_spawn).toBe(true);
      expect(r.global.tick.start_without_tl).toBe(true);
    });
  }

  test("a failing gate exits non-zero and adds no project", async () => {
    const root = repoWith(JSON.stringify(CONFIG));
    const r = await add(root, ["--project", "P"], { gate: passes(root, [], false) });
    expect(r.code).not.toBe(0);
    expect(r.global?.projects?.P).toBeUndefined();
  });

  test("a config that does not load names the file", async () => {
    const root = repoWith("not json");
    const r = await add(root, ["--project", "P"], { gate: passes(root) });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain(join(root, ".devd", "config.json"));
    expect(r.global?.projects?.P).toBeUndefined();
  });

  test("--policy without --overwrite is refused", async () => {
    const text = JSON.stringify(CONFIG);
    const root = repoWith(text);
    const r = await add(root, ["--project", "P", "--policy", "library"], { gate: passes(root) });
    expect(r.code).not.toBe(0);
    expect(readFileSync(join(root, ".devd", "config.json"), "utf8")).toBe(text);
    expect(r.global?.projects?.P).toBeUndefined();
  });
});
