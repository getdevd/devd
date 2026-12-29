import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function stub() {
  const calls: string[][] = [];
  const cwds: (string | undefined)[] = [];
  const run = async (argv: string[], opts?: { cwd?: string }) => {
    calls.push(argv);
    cwds.push(opts?.cwd);
    return {
      exit: 0,
      stdout: argv[1] === "rev-parse" ? `${SHA}\n` : "",
      stderr: "",
      seconds: 1,
    };
  };
  return { calls, cwds, run };
}

async function mod() {
  const m = await import("../../../scripts/e2e/trial.ts").catch(() => null);
  expect(m?.startTrial).toBeDefined();
  if (m === null) throw new Error("trial module is missing");
  return m;
}

// hygiene-allow machine-env: the trial reads $HOME; the tests set a fake one.
const saved = {
  // hygiene-allow machine-env: the trial reads $HOME; the test sets a fake one.
  HOME: process.env.HOME,
  root: process.env.DEVD_FIXTURE_ROOT,
  tmp: process.env.TMPDIR,
};
function restore(key: "HOME" | "TMPDIR" | "DEVD_FIXTURE_ROOT", v: string | undefined) {
  if (v === undefined) delete process.env[key];
  else process.env[key] = v;
}
afterEach(() => {
  restore("HOME", saved.HOME);
  restore("DEVD_FIXTURE_ROOT", saved.root);
  restore("TMPDIR", saved.tmp);
});

describe("startTrial", () => {
  test("makes home and work, runs prepare once", async () => {
    const { startTrial } = await mod();
    const root = tempDir("tr-");
    const s = stub();
    const t = await startTrial({ manifest, root }, s.run);
    expect(t.run_id).toMatch(UUID);
    expect(t.home).toBe(join(realpathSync(root), t.run_id, "home"));
    expect(t.work).toBe(join(realpathSync(root), t.run_id, "work"));
    expect(existsSync(t.home)).toBe(true);
    expect(existsSync(t.work)).toBe(true);
    expect(t.fixture).toEqual({ repo: manifest.repo, tag: manifest.tag, sha: SHA });
    expect(t.phase1?.exit).toBe(0);
    expect(t.phase2?.exit).toBe(0);
    const clones = s.calls.filter((a) => a[1] === "clone");
    expect(clones.length).toBe(1);
    expect(clones[0]?.[3]).toBe(t.work);
  });

  test("a non-UUID run id throws and does nothing", async () => {
    const { startTrial } = await mod();
    const root = tempDir("tr-");
    const s = stub();
    await expect(startTrial({ manifest, root, runId: "../x" }, s.run)).rejects.toThrow(
      "bad run id",
    );
    expect(s.calls.length).toBe(0);
    expect(readdirSync(root)).toEqual([]);
  });

  test("a retry resets, keeps home and returns null phases", async () => {
    const { startTrial } = await mod();
    const root = tempDir("tr-");
    const s = stub();
    const first = await startTrial({ manifest, root }, s.run);
    writeFileSync(join(first.home, "marker"), "x");
    const n = s.calls.length;
    const again = await startTrial({ manifest, root, runId: first.run_id }, s.run);
    const rest = s.calls.slice(n).map((a) => a.join(" "));
    expect(s.cwds.slice(n)).toEqual([again.work, again.work, again.work]);
    expect(rest.filter((a) => a.startsWith("git reset")).length).toBe(1);
    expect(rest.some((a) => a.includes("clone"))).toBe(false);
    expect(s.calls.filter((a) => a[1] === "clone").length).toBe(1);
    expect(existsSync(join(again.home, "marker"))).toBe(true);
    expect(again.run_id).toBe(first.run_id);
    expect(again.phase1).toBeNull();
    expect(again.phase2).toBeNull();
    const other = await startTrial({ manifest, root }, s.run);
    expect(other.run_id).not.toBe(first.run_id);
  });
});

describe("startTrial refusal", () => {
  let home: string;
  beforeEach(() => {
    // hygiene-allow temp-dir: the fake HOME must lie outside os.tmpdir().
    home = realpathSync(mkdtempSync("/var/tmp/tr-home-"));
    delete process.env.DEVD_FIXTURE_ROOT;
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const refusal = "refused: dir is not disposable";

  test("a root under a fake HOME outside tmpdir is refused", async () => {
    const { startTrial } = await mod();
    const tmp = tempDir("tr-");
    // hygiene-allow machine-env: the trial reads $HOME; the test sets a fake one.
    process.env.HOME = home;
    process.env.TMPDIR = tmp;
    const s = stub();
    const root = join(home, "trials");
    mkdirSync(root);
    await expect(startTrial({ manifest, root }, s.run)).rejects.toThrow(refusal);
    const link = join(tmp, "link");
    symlinkSync(root, link);
    await expect(startTrial({ manifest, root: link }, s.run)).rejects.toThrow(refusal);
    expect(readdirSync(root)).toEqual([]);
    expect(s.calls.length).toBe(0);
  });

  test("a root under $HOME/.devd is refused when HOME is inside tmpdir", async () => {
    const { startTrial } = await mod();
    const fakeHome = tempDir("tr-home-");
    // hygiene-allow machine-env: the trial reads $HOME; the test sets a fake one.
    process.env.HOME = fakeHome;
    const root = join(fakeHome, ".devd", "trials");
    mkdirSync(root, { recursive: true });
    const s = stub();
    await expect(startTrial({ manifest, root }, s.run)).rejects.toThrow(refusal);
    expect(readdirSync(root)).toEqual([]);
    expect(s.calls.length).toBe(0);
  });
});

describe("writeReport", () => {
  const trial = {
    run_id: "11111111-1111-4111-8111-111111111111",
    home: "/h",
    work: "/w",
    fixture: { repo: "a/b", tag: "v1", sha: SHA },
    phase1: { exit: 0, seconds: 1, log_path: "/l1" },
    phase2: null,
  };

  test("writes the six fields and leaves no temp file", async () => {
    const { writeReport } = await mod();
    const dir = tempDir("tr-");
    const path = join(dir, "report.json");
    writeReport(trial, path);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(trial);
    expect(readdirSync(dir)).toEqual(["report.json"]);
  });

  test("a failed rename throws and leaves no temp file in the directory", async () => {
    const { writeReport } = await mod();
    const dir = tempDir("tr-");
    const path = join(dir, "report.json");
    mkdirSync(join(path, "full"), { recursive: true });
    expect(() => writeReport(trial, path)).toThrow();
    expect(readdirSync(dir)).toEqual(["report.json"]);
  });

  test("refuses a path under $HOME/.devd, also through a symlink", async () => {
    const { writeReport } = await mod();
    const fakeHome = tempDir("tr-home-");
    // hygiene-allow machine-env: the trial reads $HOME; the test sets a fake one.
    process.env.HOME = fakeHome;
    const devd = join(fakeHome, ".devd");
    mkdirSync(join(devd, "sub"), { recursive: true });
    const link = join(tempDir("tr-"), "link");
    symlinkSync(join(devd, "sub"), link);
    for (const p of [join(devd, "r.json"), join(devd, "sub", "r.json"), join(link, "r.json")]) {
      expect(() => writeReport(trial, p)).toThrow();
    }
    expect(readdirSync(join(devd, "sub"))).toEqual([]);
    expect(readdirSync(devd)).toEqual(["sub"]);
  });
});
