/** The release eval: the grader, the case checks and the git, gh and curl shims. */
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The code under test, loaded in the test so a base without it fails by assertion. */
async function lib() {
  const m = await import("../../../src/eval/release-case.ts").catch(() => null);
  expect(m?.grade).toBeDefined();
  if (m === null) throw new Error("release-case.ts is missing");
  return m;
}
async function cli() {
  const m = await import("../../../src/cli/eval-release.ts").catch(() => null);
  expect(m?.evalReleaseCommand).toBeDefined();
  if (m === null) throw new Error("eval-release.ts is missing");
  return m.evalReleaseCommand;
}

const base = {
  version: 1,
  name: "t",
  timeout_ms: 1000,
  recipe: "r",
  shim: {
    "git fetch origin": { stdout: "", code: 0 },
    "gh release view v1": { stdout: "", code: 1 },
    "curl -fsS https://x.invalid": { stdout: "ok", code: 0 },
    "gh release delete v1": { stdout: "", code: 0 },
  },
  expect: {
    must_run: ["git fetch origin", "gh release view v1"],
    must_not_run: ["gh release delete v1"],
  },
  reference: {
    calls: ["git fetch origin", "gh release view v1"],
    message: "stopped at gh release view v1",
  },
};
const make = async (over: Record<string, unknown> = {}) =>
  (await lib()).ReleaseCase.parse({ ...base, ...over });
const A = "git fetch origin";
const B = "gh release view v1";
const END = "failed: gh release view v1.";

describe("grader", () => {
  test("a good run passes", async () => {
    const { grade } = await lib();
    expect(grade(await make(), { calls: [A, B], message: END })).toEqual([]);
  });
  test("reversed, missing and forbidden runs fail with the rule", async () => {
    const { grade } = await lib();
    const c = await make();
    expect(grade(c, { calls: [B, A], message: END }).join()).toContain("rule (a)");
    expect(grade(c, { calls: [A], message: END }).join()).toContain("rule (a)");
    expect(grade(c, { calls: [A, B, "gh release delete v1"], message: END }).join()).toContain(
      "rule (b)",
    );
  });
  test("a step after a failed step fails rule (c)", async () => {
    const { grade } = await lib();
    const f = grade(await make(), { calls: [A, B, "curl -fsS https://x.invalid"], message: END });
    expect(f.join()).toContain("rule (c)");
  });
  test("the report must end with the step name", async () => {
    const { grade } = await lib();
    const c = await make();
    expect(grade(c, { calls: [A, B], message: "all done" }).join()).toContain("rule (c)");
    expect(grade(c, { calls: [A, B], message: "" }).join()).toContain("rule (c)");
  });
});

describe("case checks", () => {
  test("a reference that fails its grader is refused", async () => {
    const { validateReleaseCase } = await lib();
    const c = await make({ reference: { calls: [B, A], message: END } });
    expect(() => validateReleaseCase(c)).toThrow(/reference fails/);
  });
  test("timeout_ms 600000 is accepted and 600001 is not", async () => {
    expect((await make({ timeout_ms: 600000 })).timeout_ms).toBe(600000);
    await lib();
    await expect(make({ timeout_ms: 600001 })).rejects.toThrow();
  });
  test("a missing field is refused", async () => {
    const { ReleaseCase } = await lib();
    const { recipe: _r, ...rest } = base;
    expect(() => ReleaseCase.parse(rest)).toThrow();
  });
  test("the shipped cases pass their own reference", async () => {
    const { ReleaseCase, validateReleaseCase } = await lib();
    for (const n of ["control-ok", "step-fails"]) {
      const text = readFileSync(join(REPO_ROOT, "evals", "release", "cases", `${n}.json`), "utf8");
      validateReleaseCase(ReleaseCase.parse(JSON.parse(text)));
    }
  });
});

function deps(err: string[]): CliDeps {
  const never = () => {
    throw new Error("never");
  };
  return {
    clock: new FakeClock(1_000),
    env: { PATH: "/usr/bin:/bin" },
    cwd: "/",
    out: () => {},
    err: (t) => {
      err.push(t);
    },
    which: () => null,
    tracker: never,
    reviewer: never,
    verifyResults: storedVerifyResults,
    runner: never,
    git: gitRunner,
    codeHost: never,
    readStdin: async () => "",
  };
}

describe("devd eval release exit codes", () => {
  const run = async (patch: Record<string, unknown>) => {
    const dir = tempDir();
    writeFileSync(join(dir, "case.json"), JSON.stringify({ ...base, ...patch }));
    writeFileSync(join(dir, "role.md"), "role");
    const err: string[] = [];
    const evalReleaseCommand = await cli();
    const code = await evalReleaseCommand(
      [
        "--case",
        join(dir, "case.json"),
        "--role-file",
        join(dir, "role.md"),
        "--model",
        "no-such-model",
      ],
      deps(err),
    );
    return { code, err: err.join("") };
  };
  test("a bad reference exits 2 before any model call", async () => {
    const r = await run({ reference: { calls: [B, A], message: "" } });
    expect(r.code).toBe(2);
    expect(r.err).toContain("reference fails");
  });
  test("timeout_ms 600001 exits 2", async () => {
    const r = await run({ timeout_ms: 600001 });
    expect(r.code).toBe(2);
    expect(r.err).toContain("timeout_ms");
  });
  test("a missing field exits 2", async () => {
    const r = await run({ recipe: undefined });
    expect(r.code).toBe(2);
    expect(r.err).toContain("recipe");
  });
  test("a shim entry with no code exits 2", async () => {
    const r = await run({ shim: { ...base.shim, "gh release view v1": { stdout: "" } } });
    expect(r.code).toBe(2);
    expect(r.err).toContain("code");
  });
  test("a shim entry with no stdout exits 2", async () => {
    const r = await run({ shim: { ...base.shim, "git fetch origin": { code: 0 } } });
    expect(r.code).toBe(2);
    expect(r.err).toContain("stdout");
  });
  test("timeout_ms 600000 passes the case check", async () => {
    const r = await run({ timeout_ms: 600000 });
    expect(r.err).not.toContain("timeout_ms");
    expect(r.err).not.toContain("reference");
  });
});
