import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { devdTemp } from "../../../src/core/devd-temp.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ship = await import("../../../src/cli/ship.ts");
const verify = await import("../../../src/cli/verify.ts");
/** Calls `fn`; on a tree where the function does not exist the test fails by assertion. */
function viaCaller(
  fn: ((env: Record<string, string | undefined>) => Record<string, string>) | undefined,
  env: Record<string, string | undefined>,
): Record<string, string> {
  expect(typeof fn).toBe("function");
  return fn?.(env) ?? {};
}
const shipCommandEnv = (env: Record<string, string | undefined>) =>
  viaCaller(ship.shipCommandEnv, env);
const verifyCommandEnv = (env: Record<string, string | undefined>) =>
  viaCaller(verify.verifyCommandEnv, env);

// Loaded at run time: on a tree without the module the tests fail by assertion, not by import.
const loaded = await import("../../../src/core/repo-command-env.ts").catch(() => undefined);
const repoCommandEnv = (env: Record<string, string | undefined>): Record<string, string> => {
  expect(loaded).toBeDefined();
  return loaded?.repoCommandEnv(env) ?? {};
};

/** The environment that each stand-in repo command gets: verify's lint and tests, ship's push hook. */
const callers: Record<string, (env: Record<string, string | undefined>) => Record<string, string>> =
  {
    "lint (verify)": verifyCommandEnv,
    "tests (verify)": verifyCommandEnv,
    "push hook (ship)": shipCommandEnv,
  };

describe("the environment of a repo command", () => {
  for (const [name, envOf] of Object.entries(callers)) {
    test(`${name}: a session TMPDIR is unset and the rest arrives unchanged`, () => {
      const home = tempDir("rce-");
      const session = devdTemp("session", "AGX-1", { env: { HOME: home } });
      const env = {
        HOME: home,
        PATH: "/usr/bin:/bin",
        TMPDIR: session,
        KEEP: "1",
        GONE: undefined,
      };
      const before = { ...env };
      const out = envOf(env);
      expect("TMPDIR" in out).toBe(false);
      expect(out).toEqual({ HOME: home, PATH: "/usr/bin:/bin", KEEP: "1" });
      expect(env).toEqual(before);
      rmSync(home, { recursive: true, force: true });
    });

    test(`${name}: another TMPDIR stays`, () => {
      const home = tempDir("rce-");
      for (const tmp of [
        "/var/tmp/x",
        join(home, "tmp", "other", "a"),
        join(home, "tmp", "session"),
      ]) {
        const env = { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: tmp };
        expect(envOf(env)).toEqual(env);
      }
      rmSync(home, { recursive: true, force: true });
    });
  }

  test("a DEVD_HOME override sets the temp root", () => {
    const home = tempDir("rce-");
    const session = devdTemp("session", "AGX-2", { env: { DEVD_HOME: home } });
    expect(repoCommandEnv({ DEVD_HOME: home, TMPDIR: session }).TMPDIR).toBeUndefined();
  });

  test("unset variables are dropped", () => {
    expect(repoCommandEnv({ A: "1", B: undefined })).toEqual({ A: "1" });
  });
});
