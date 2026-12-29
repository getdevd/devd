import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoCommand } from "../../../src/cli/repo-add.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOME = "/home/fx";

function repo(files: Record<string, string>) {
  const root = tempDir("repo-add-writable-");
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { build: "tsc" } }));
  writeFileSync(join(root, "package-lock.json"), "");
  for (const [f, body] of Object.entries(files)) writeFileSync(join(root, f), body);
  return root;
}

async function add(root: string, home: string, extra: string[] = [], seed?: unknown) {
  const out: string[] = [];
  const base = depsFor(
    { home, clock: new FakeClock() },
    (t) => out.push(t),
    () => {},
  );
  const deps = {
    ...base,
    env: { ...base.env, HOME: HOME, DEVD_HOME: home },
    cwd: root,
    repoAdd: {
      isTTY: () => false,
      version: async () => "v20.1.0",
      gate: async () => ({ ok: true, detail: "" }),
    },
  };
  if (seed !== undefined) {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.json"), JSON.stringify(seed));
  }
  const code = await repoCommand(["add", root, "--default-branch", "main", ...extra], deps);
  return { code, out: out.join("") };
}

const globalOf = (home: string): Record<string, unknown> => {
  try {
    return JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  } catch {
    return { missing: true };
  }
};

describe("repo add: writable folders", () => {
  test("pyproject, pytest.ini and package.json name folders outside the repo", async () => {
    const py = repo({
      "pyproject.toml": `[tool.pytest.ini_options]\ncache_dir = "~/.cache/fx-pytest"\naddopts = "--basetemp=/var/tmp/fx-base"\n`,
    });
    const a = await add(py, tempDir("home-"));
    expect(a.out).toContain(`${HOME}/.cache/fx-pytest`);
    expect(a.out).toContain("/var/tmp/fx-base");
    const rel = repo({
      "pyproject.toml": `[tool.pytest.ini_options]\ncache_dir = ".pytest_cache"\n`,
    });
    expect((await add(rel, tempDir("home-"))).out).not.toContain("engineer_writable");
    const ini = repo({ "pytest.ini": "[pytest]\ncache_dir = /var/tmp/fx-ini\n" });
    expect((await add(ini, tempDir("home-"))).out).toContain("/var/tmp/fx-ini");
    const pkg = repo({
      "x.txt": "",
      "package.json": JSON.stringify({
        scripts: {
          build: "tsc",
          lint: "eslint --cache --cache-location=$HOME/.cache/fx-eslint .",
          a: "tool --cache-dir /var/tmp/fx-a",
          b: `jest --cacheDir=\${HOME}/.cache/fx-b`,
        },
      }),
    });
    const p = (await add(pkg, tempDir("home-"))).out;
    for (const dir of [`${HOME}/.cache/fx-eslint`, "/var/tmp/fx-a", `${HOME}/.cache/fx-b`])
      expect(p).toContain(dir);
  });

  test("a shell separator ends the path and a '..cache' folder inside the repo is not outside", async () => {
    const root = repo({
      "x.txt": "",
      "package.json": JSON.stringify({
        scripts: { build: "tsc", lint: "eslint --cache-location /var/tmp/fx-sep; echo done" },
      }),
    });
    const r = (await add(root, tempDir("home-"))).out;
    expect(r).toContain("/var/tmp/fx-sep");
    expect(r).not.toContain("fx-sep;");
    const ini = repo({ "pytest.ini": "[pytest]\naddopts = --basetemp=/var/tmp/fx(1);b\n" });
    expect((await add(ini, tempDir("home-"))).out).toContain("/var/tmp/fx(1);b");
    const nested = repo({
      "pyproject.toml": "[tool.pytest.ini_options]\n",
    });
    writeFileSync(
      join(nested, "package.json"),
      JSON.stringify({ scripts: { build: "x", a: `t --cache-dir ${nested}/..cache/x` } }),
    );
    expect((await add(nested, tempDir("home-"))).out).not.toContain("engineer_writable");
  });

  test("a folder inside the devd home is left out with one line", async () => {
    const home = tempDir("devd-home-");
    const root = repo({
      "pyproject.toml": `[tool.pytest.ini_options]\ncache_dir = "${home}/cache"\n`,
    });
    const r = await add(root, home, ["--project", "fx"]);
    expect(r.out).toContain(`left out of engineer_writable: ${home}/cache`);
    expect(r.out.match(/left out/g)?.length).toBe(1);
    expect(globalOf(home).projects).toEqual({ fx: { repo: root } });
  });

  test("a new project gets the folders, an existing one is unchanged, none writes no key", async () => {
    const root = repo({
      "pyproject.toml": `[tool.pytest.ini_options]\ncache_dir = "/var/tmp/fx-c"\n`,
    });
    const home = tempDir("home-");
    await add(root, home, ["--project", "fx"]);
    const written = globalOf(home);
    expect(written.projects).toEqual({ fx: { repo: root, engineer_writable: ["/var/tmp/fx-c"] } });
    expect(Config.safeParse(written).success).toBe(true);

    const seeded = tempDir("home-");
    const seed = { projects: { fx: { repo: "/elsewhere" } }, tick: { auto_spawn: false } };
    const again = repo({
      "pyproject.toml": `[tool.pytest.ini_options]\ncache_dir = "/var/tmp/fx-c"\n`,
    });
    const r = await add(again, seeded, ["--project", "fx"], seed);
    expect(globalOf(seeded)).toEqual(seed);
    expect(r.out).toContain("projects.fx.engineer_writable: /var/tmp/fx-c");

    const plain = repo({});
    const none = tempDir("home-");
    await add(plain, none, ["--project", "fx"]);
    expect(globalOf(none).projects).toEqual({ fx: { repo: plain } });
  });

  test("without --project the folders are in the next line", async () => {
    const root = repo({
      "pyproject.toml": `[tool.pytest.ini_options]\ncache_dir = "/var/tmp/fx-d"\n`,
    });
    expect((await add(root, tempDir("home-"))).out).toContain("next: devd repo add");
  });
});
