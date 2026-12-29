import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RepoAddIo } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

function bunRepo(lock = true) {
  const root = tempDir();
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
  if (lock) writeFileSync(join(root, "bun.lock"), "");
  return root;
}

async function add(root: string, args: string[], io: RepoAddIo, clock = new FakeClock()) {
  const out: string[] = [];
  const errs: string[] = [];
  const deps = {
    ...depsFor(
      { home: root, clock },
      (t) => out.push(t),
      (t) => errs.push(t),
    ),
    cwd: root,
    // No terminal unless the test gives one: the runner's stdin never decides a prompt.
    repoAdd: { isTTY: () => false, ...io },
  };
  const mod = await import("../../../src/cli/repo-add.ts").catch(() => null);
  expect(mod?.repoCommand).toBeDefined();
  const code = await mod?.repoCommand(["add", root, ...args], deps);
  return { code: code ?? -1, out: out.join(""), err: errs.join(""), clock };
}

const writes =
  (root: string, ok = true) =>
  async (_r: string, cfg: { test_report?: string | undefined }) => {
    mkdirSync(join(root, ".devd"), { recursive: true });
    writeFileSync(join(root, cfg.test_report ?? ""), "<testsuites/>");
    return { ok, detail: "boom" };
  };
const cfgOf = (root: string) => join(root, ".devd", "config.json");
const YES: RepoAddIo = {
  remoteHead: async () => "develop",
  isTTY: () => true,
  confirm: async () => true,
  ask: async () => "library",
};

describe("devd repo add", () => {
  test("writes exactly the bun keys", async () => {
    const root = bunRepo();
    const r = await add(root, [], { ...YES, gate: writes(root) });
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(cfgOf(root), "utf8"))).toEqual({
      lint: ["bun", "run", "lint"],
      test: ["bun", "test"],
      setup: ["bun", "install", "--frozen-lockfile"],
      test_report: ".devd/test-report.json",
      default_branch: "develop",
      verify: { targeted_cmd: "bun test {files}", test_globs: ["test/**/*.test.ts"] },
      release: { mode: "merge", authority: "em" },
    });
  });

  test("prints pass with the elapsed time, fail with a non-zero exit", async () => {
    const root = bunRepo();
    const clock = new FakeClock();
    const slow = (ok: boolean) => async (r: string, c: { test_report?: string | undefined }) => {
      clock.advance(1500);
      return writes(root, ok)(r, c);
    };
    const pass = await add(root, ["--default-branch", "main"], { gate: slow(true) }, clock);
    expect(pass.code).toBe(0);
    expect(pass.out).toContain("gate pass in 1.5 s");
    const fail = await add(
      root,
      ["--default-branch", "main", "--overwrite"],
      { gate: slow(false) },
      clock,
    );
    expect(fail.code).not.toBe(0);
    expect(fail.err).toContain("gate fail");
  });

  test("fails when the gate wrote no report or left a stale one", async () => {
    const root = bunRepo();
    mkdirSync(join(root, ".devd"), { recursive: true });
    writeFileSync(join(root, ".devd", "test-report.json"), "stale");
    const r = await add(root, ["--default-branch", "main"], {
      gate: async () => ({ ok: true, detail: "" }),
    });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("no test report");
  });

  test("refuses an existing config unless --overwrite", async () => {
    const root = bunRepo();
    mkdirSync(join(root, ".devd"));
    writeFileSync(cfgOf(root), "mine");
    const r = await add(root, ["--default-branch", "main"], { gate: writes(root) });
    expect(r.code).not.toBe(0);
    expect(readFileSync(cfgOf(root), "utf8")).toBe("mine");
    const o = await add(root, ["--default-branch", "main", "--overwrite"], { gate: writes(root) });
    expect(o.code).toBe(0);
    expect(readFileSync(cfgOf(root), "utf8")).not.toBe("mine");
  });

  test("refuses a repo with no package.json or no bun lockfile, writing nothing", async () => {
    const noLock = bunRepo(false);
    const none = tempDir();
    for (const root of [noLock, none]) {
      const r = await add(root, ["--default-branch", "main"], { gate: writes(root) });
      expect(r.code).not.toBe(0);
      expect(r.err).toMatch(/only bun|no lockfile/);
      expect(existsSync(cfgOf(root))).toBe(false);
    }
  });

  test("default branch: accept writes, reject and no TTY write nothing", async () => {
    const reject = bunRepo();
    const r1 = await add(reject, [], { ...YES, confirm: async () => false, gate: writes(reject) });
    expect(r1.code).not.toBe(0);
    expect(existsSync(cfgOf(reject))).toBe(false);
    const noTty = bunRepo();
    const r2 = await add(noTty, [], { ...YES, isTTY: () => false, gate: writes(noTty) });
    expect(r2.code).not.toBe(0);
    expect(existsSync(cfgOf(noTty))).toBe(false);
    const flag = bunRepo();
    const r3 = await add(flag, ["--default-branch", "trunk"], {
      isTTY: () => false,
      gate: writes(flag),
    });
    expect(r3.code).toBe(0);
    expect(JSON.parse(readFileSync(cfgOf(flag), "utf8")).default_branch).toBe("trunk");
  });

  test("a remote with no HEAD requires --default-branch", async () => {
    const root = bunRepo();
    const r = await add(root, [], { ...YES, remoteHead: async () => null, gate: writes(root) });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("--default-branch");
    expect(existsSync(cfgOf(root))).toBe(false);
  });
});
