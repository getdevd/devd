import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempDir } from "../../helpers/tmp.ts";

const SHA = "f10dee89ced5956b73c1cdc416d6bc0fd54d63b7";
const manifest = {
  repo: "honojs/hono",
  tag: "v4.12.18",
  sha: SHA,
  install: ["bun", "install"],
  test: ["bun", "run", "test:node"],
  limit_s: 60,
};

type Call = { argv: string[]; opts?: undefined | { cwd?: string; timeout_s?: number } };
type Result = {
  exit: number;
  stdout: string;
  stderr: string;
  timed_out?: boolean;
  seconds: number;
};

function stub(over: (argv: string[]) => Partial<Result> | undefined = () => undefined) {
  const calls: Call[] = [];
  const run = async (argv: string[], opts?: Call["opts"]): Promise<Result> => {
    calls.push({ argv, opts });
    const base: Result = {
      exit: 0,
      stdout: argv[1] === "rev-parse" ? `${SHA}\n` : "",
      stderr: "",
      seconds: 1,
    };
    return { ...base, ...over(argv) };
  };
  return { calls, run };
}

async function mod() {
  const m = await import("../../../scripts/e2e/fixture.ts").catch(() => null);
  expect(m?.prepare).toBeDefined();
  if (m === null) throw new Error("fixture module is missing");
  return m;
}

const isWrapped = (a: string[]) => a[0] === "unshare" && a[1] === "-rn" && a[2] === "--";

describe("prepare", () => {
  test("runs install before test and logs under dir", async () => {
    const { prepare } = await mod();
    const dir = tempDir("fx-");
    const s = stub();
    const r = await prepare(manifest, dir, s.run);
    expect(r.phase1.exit).toBe(0);
    expect(r.phase2.exit).toBe(0);
    for (const p of [r.phase1, r.phase2]) {
      expect(p.log_path.startsWith(`${dir}/`)).toBe(true);
      expect(readFileSync(p.log_path, "utf8")).toContain("[exit 0]");
    }
    const names = s.calls.map((c) => c.argv.join(" "));
    expect(names.indexOf("bun install")).toBeLessThan(
      names.indexOf("unshare -rn -- bun run test:node"),
    );
  });

  test("a failing phase 1 stops before phase 2", async () => {
    const { prepare } = await mod();
    const s = stub((a) => (a[0] === "bun" ? { exit: 1 } : undefined));
    await expect(prepare(manifest, tempDir("fx-"), s.run)).rejects.toThrow("phase 1 failed");
    expect(s.calls.some((c) => c.argv[0] === "unshare")).toBe(false);
  });

  test("a HEAD that differs from sha fails", async () => {
    const { prepare } = await mod();
    const s = stub((a) => (a[1] === "rev-parse" ? { stdout: "abc\n" } : undefined));
    await expect(prepare(manifest, tempDir("fx-"), s.run)).rejects.toThrow("fixture sha mismatch");
    expect(s.calls.some((c) => c.argv[0] === "bun")).toBe(false);
  });

  test("a phase 2 that reports more seconds than limit_s times out", async () => {
    const { prepare } = await mod();
    const s = stub((a) => (isWrapped(a) && a[3] === "bun" ? { seconds: 61 } : undefined));
    await expect(prepare(manifest, tempDir("fx-"), s.run)).rejects.toThrow("phase 2 timed out");
  });

  test("only the test command gets the network block", async () => {
    const { prepare } = await mod();
    const s = stub();
    await prepare(manifest, tempDir("fx-"), s.run);
    const install = s.calls.find((c) => c.argv.join(" ") === "bun install");
    expect(install).toBeDefined();
    expect(
      s.calls.filter((c) => isWrapped(c.argv) && c.argv[3] !== "true").map((c) => c.argv.slice(3)),
    ).toEqual([manifest.test]);
    expect(s.calls.find((c) => isWrapped(c.argv) && c.argv[3] === "bun")?.opts?.timeout_s).toBe(60);
  });

  test("a failing unshare probe gives no network block available", async () => {
    const { prepare } = await mod();
    const s = stub((a) => (isWrapped(a) && a[3] === "true" ? { exit: 1 } : undefined));
    await expect(prepare(manifest, tempDir("fx-"), s.run)).rejects.toThrow(
      "no network block available",
    );
  });

  test("a phase 2 over limit_s gives phase 2 timed out", async () => {
    const { prepare } = await mod();
    const s = stub((a) =>
      isWrapped(a) && a[3] === "bun" ? { exit: 137, timed_out: true } : undefined,
    );
    await expect(prepare(manifest, tempDir("fx-"), s.run)).rejects.toThrow("phase 2 timed out");
  });
});

describe("hono.json", () => {
  test("pins the owner-chosen source and prepare issues the steps in order", async () => {
    const { prepare } = await mod();
    const hono = JSON.parse(
      readFileSync(join(import.meta.dir, "../../../scripts/e2e/fixtures/hono.json"), "utf8"),
    );
    expect(hono.repo).toBe("honojs/hono");
    expect(hono.tag).toBe("v4.12.18");
    expect(hono.sha).toBe(SHA);
    const s = stub();
    await prepare(hono, tempDir("fx-"), s.run);
    const steps = s.calls
      .map((c) => c.argv)
      .filter((a) => a[1] !== "rev-parse" && a[3] !== "true")
      .map((a) => (a[0] === "git" ? `git ${a[1]}` : isWrapped(a) ? "test" : "install"));
    expect(steps).toEqual(["git clone", "git checkout", "install", "test"]);
  });
});

describe("reset", () => {
  // hygiene-allow machine-env: reset reads $HOME; the test sets a fake one.
  const saved = { HOME: process.env.HOME, root: process.env.DEVD_FIXTURE_ROOT };
  let home: string;
  beforeEach(() => {
    // hygiene-allow temp-dir: the fake HOME must lie outside os.tmpdir().
    home = realpathSync(mkdtempSync("/var/tmp/fx-home-"));
    // hygiene-allow machine-env: reset reads $HOME; the test sets a fake one.
    process.env.HOME = home;
    delete process.env.DEVD_FIXTURE_ROOT;
  });
  afterEach(() => {
    // hygiene-allow machine-env: restores the saved HOME.
    process.env.HOME = saved.HOME;
    if (saved.root === undefined) delete process.env.DEVD_FIXTURE_ROOT;
    else process.env.DEVD_FIXTURE_ROOT = saved.root;
    rmSync(home, { recursive: true, force: true });
  });

  const refusal = "refused: dir is not disposable";

  test("accepts dirs under tmpdir and DEVD_FIXTURE_ROOT", async () => {
    const { reset } = await mod();
    // hygiene-allow temp-dir: asserts the fake HOME is outside os.tmpdir().
    expect(realpathSync(tmpdir()).startsWith(home)).toBe(false);
    const a = tempDir("fx-");
    const s = stub();
    await reset(manifest, a, s.run);
    const argvs = s.calls.map((c) => c.argv.join(" "));
    expect(argvs).toContain(`git reset --hard ${SHA}`);
    expect(argvs.some((x) => x.startsWith("git clean") && x.includes("d"))).toBe(true);

    const root = join(home, "fixtures");
    mkdirSync(join(root, "c"), { recursive: true });
    process.env.DEVD_FIXTURE_ROOT = root;
    const s2 = stub();
    await reset(manifest, join(root, "c"), s2.run);
    expect(s2.calls.length).toBeGreaterThan(0);
  });

  test("refuses $HOME/project and a symlink into it", async () => {
    const { reset } = await mod();
    mkdirSync(join(home, "project"));
    const link = join(tempDir("fx-"), "link");
    symlinkSync(join(home, "project"), link);
    for (const d of [join(home, "project"), link]) {
      const s = stub();
      await expect(reset(manifest, d, s.run)).rejects.toThrow(refusal);
      expect(s.calls.length).toBe(0);
    }
  });

  test("an unset or missing DEVD_FIXTURE_ROOT is ignored", async () => {
    const { reset } = await mod();
    const outside = join(home, "elsewhere");
    mkdirSync(outside);
    for (const root of [undefined, join(home, "no-such-root")]) {
      if (root === undefined) delete process.env.DEVD_FIXTURE_ROOT;
      else process.env.DEVD_FIXTURE_ROOT = root;
      const s = stub();
      await expect(reset(manifest, outside, s.run)).rejects.toThrow(refusal);
      expect(s.calls.length).toBe(0);
      await reset(manifest, tempDir("fx-"), stub().run);
    }
  });

  test("ignores a DEVD_FIXTURE_ROOT under $HOME/.devd", async () => {
    const { reset } = await mod();
    const root = join(home, ".devd", "fx");
    mkdirSync(join(root, "c"), { recursive: true });
    process.env.DEVD_FIXTURE_ROOT = root;
    const s = stub();
    await expect(reset(manifest, join(root, "c"), s.run)).rejects.toThrow(refusal);
    expect(s.calls.length).toBe(0);
  });
});
