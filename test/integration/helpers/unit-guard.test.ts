/**
 * The unit tier's runtime guard (test/unit/guard.ts). A fixture file takes each
 * forbidden route, directly, under another name and through a helper module. Under the
 * guard every route throws the guard's error; without it the same fixture fails, which
 * proves each route is real.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readJunit } from "../../../src/verify/junit.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const FIXTURE = "./test/fixtures/unit-guard/routes.fixture.ts";
const ROUTES = 18;
const RUN_MS = 20_000;

async function routes(preload: readonly string[]) {
  const report = join(tempDir(), "junit.xml");
  await exec({
    cmd: process.execPath,
    args: ["test", ...preload, "--reporter=junit", "--reporter-outfile", report, FIXTURE],
    purpose: "test: the unit guard's route fixtures",
    timeoutMs: RUN_MS,
    cwd: REPO_ROOT,
    env: childEnv(tempDir()),
  });
  const junit = readJunit(existsSync(report) ? readFileSync(report, "utf8") : "");
  if (!junit.ok) throw new Error(`no readable report: ${junit.error}`);
  return [...junit.value.tests.values()].map((outcomes) => outcomes.join(","));
}

describe("the unit guard", () => {
  test(
    "every forbidden route throws the guard's error under the guard, and is real without it",
    async () => {
      const guarded = await routes(["--preload", "./test/unit/guard.ts"]);
      expect(guarded).toEqual(Array.from({ length: ROUTES }, () => "passed"));
      const unguarded = await routes([]);
      expect(unguarded).toHaveLength(ROUTES);
      expect(unguarded.filter((o) => o === "passed")).toEqual([]);
    },
    2 * RUN_MS + 5_000,
  );
});
