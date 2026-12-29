import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Check, ReplayPorts } from "../../../src/eval/roadmap-case.ts";
import { tempDir } from "../../helpers/tmp.ts";

/**
 * Two local repos as plain folders. A worktree at `landed` holds `ok.test.ts` in `api` only;
 * the fake `bun test` passes where that file exists, as a real `bun test` would. A `setup`
 * of `["false"]` fails. No process starts.
 */
const ports = (): ReplayPorts => {
  const root = tempDir();
  let n = 0;
  return {
    prepare: async (repo, commit) => {
      n += 1;
      const dir = join(root, `${repo.name}-${n}`);
      mkdirSync(dir);
      if (repo.name === "api" && commit === repo.landed) writeFileSync(join(dir, "ok.test.ts"), "");
      if (repo.setup[0] === "false") throw new Error("setup command failed");
      return dir;
    },
    exec: async (dir, command) =>
      command === "bun test" && existsSync(join(dir, "ok.test.ts")) ? 0 : 1,
    exists: async (_dir, command) => command === "bun test",
  };
};

/** The module loads inside each test, so a base without it fails by assertion. */
async function replayModule() {
  const mod = await import("../../../src/eval/roadmap-case.ts").catch(() => null);
  expect(mod?.replayGrade).toBeDefined();
  if (mod === null) throw new Error("roadmap-case.ts is missing");
  return mod;
}

const fixtureCase = async (webSetup: string[]) => {
  const { ReplayCase } = await replayModule();
  return ReplayCase.parse({
    version: 1,
    name: "routing",
    brief: "b",
    repos: [
      { name: "api", clone: "/c/api", base: "a0", landed: "a1" },
      { name: "web", clone: "/c/web", base: "w0", landed: "w1", setup: webSetup },
    ],
    reference: { run: "bun test", pass: "exit 0", repo: "api" },
  });
};

const check = (repo: string): Check => ({ run: "bun test", repo, tag: "unit" });

describe("roadmap replay routing", () => {
  test("a check runs in the repo it names", async () => {
    const { replayGrade } = await replayModule();
    const c = await fixtureCase([]);
    const good = await replayGrade(c, [check("api")], ports());
    expect(good.passed).toBe(true);
    expect(good.checks[0]).toMatchObject({ base: false, landed: true });
    const bad = await replayGrade(c, [check("web")], ports());
    expect(bad.passed).toBe(false);
    expect(bad.checks[0]).toMatchObject({ base: false, landed: false });
  });

  test("a check that names no repo of the case is not replayable", async () => {
    const { replayGrade } = await replayModule();
    const r = await replayGrade(await fixtureCase([]), [check("api"), check("nope")], ports());
    expect(r.checks[1]?.replayable).toBe(false);
    expect(r.passed).toBe(true);
  });

  test("a reference that passes on base is a case error", async () => {
    const { replayGrade, ReplayCaseError } = await replayModule();
    const p = { ...ports(), exec: async () => 0 };
    await expect(replayGrade(await fixtureCase([]), [check("api")], p)).rejects.toBeInstanceOf(
      ReplayCaseError,
    );
  });

  test("a setup that fails in web is a case error", async () => {
    const { replayGrade, ReplayCaseError } = await replayModule();
    await expect(
      replayGrade(await fixtureCase(["false"]), [check("api")], ports()),
    ).rejects.toBeInstanceOf(ReplayCaseError);
  });

  test("a check that calls a script from roadmap-cards/checks grades passed; one naming a file absent at landed fails", async () => {
    const { replayGrade } = await replayModule();
    const base = ports();
    const p: ReplayPorts = {
      ...base,
      prepare: async (repo, commit) => {
        const dir = await base.prepare(repo, commit);
        // The runner copies the check folder into both worktrees; the script tests for ok.test.ts.
        mkdirSync(join(dir, "checks"));
        writeFileSync(join(dir, "checks", "probe.sh"), "");
        return dir;
      },
      exec: async (dir, command) => {
        if (command === "bash checks/probe.sh") return existsSync(join(dir, "ok.test.ts")) ? 0 : 1;
        if (command === "bun test") return existsSync(join(dir, "ok.test.ts")) ? 0 : 1;
        return 1;
      },
      exists: async () => true,
    };
    const c = await fixtureCase([]);
    const ok = await replayGrade(c, [{ run: "bash checks/probe.sh", repo: "api", tag: "unit" }], p);
    expect(ok.passed).toBe(true);
    const missing = await replayGrade(
      c,
      [{ run: "bash src/absent.sh", repo: "api", tag: "unit" }],
      p,
    );
    expect(missing.passed).toBe(false);
    expect(missing.checks[0]).toMatchObject({ base: false, landed: false });
  });
});
