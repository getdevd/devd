/** `devd repo add` on a clone whose marker is stale: the install runs once, before lint. */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoCommand } from "../../../src/cli/repo-add.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { exec } from "../../helpers/cli.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("a stale marker with no node_modules runs the install once before lint", async () => {
  const root = tempDir();
  const log = join(tempDir(), "setup-calls");
  const dep = join(root, "dep");
  mkdirSync(dep);
  writeFileSync(join(dep, "package.json"), '{"name":"dep","version":"1.0.0"}');
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      scripts: { lint: "true", test: "bun test" },
      dependencies: { dep: "file:./dep" },
    }),
  );
  await exec({
    cmd: "bun",
    args: ["install"],
    cwd: root,
    purpose: "test lock",
    // hygiene-allow real-deadline: the cap of a local install; one call, 10 s.
    timeoutMs: 10_000,
  });
  rmSync(join(root, "node_modules"), { recursive: true, force: true });
  mkdirSync(join(root, ".devd"));
  writeFileSync(join(root, ".devd", "setup-done"), "");
  const report = '<testsuites><testsuite name="s" tests="0"/></testsuites>';
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({
      setup: ["sh", "-c", `echo x >> ${log} && bun install --frozen-lockfile`],
      lint: ["sh", "-c", `test "$(wc -l < ${log})" = 1 && test -d node_modules`],
      test: ["sh", "-c", `printf '%s' '${report}' > .devd/test-report.json`],
      test_report: ".devd/test-report.json",
      default_branch: "main",
      // hygiene-allow real-deadline: caps each of the three gate commands, 60 s in all.
      command_timeout_ms: 20_000,
    }),
  );
  const errs: string[] = [];
  const deps = {
    ...depsFor(
      { home: root, clock: new FakeClock() },
      () => {},
      (t: string) => errs.push(t),
    ),
    cwd: root,
    // hygiene-allow real-deadline: caps each of the three gate commands, 60 s in all.
    repoAdd: { timeoutMs: 20_000, isTTY: () => false },
  };
  const code = await repoCommand(
    ["add", root, "--overwrite", "--default-branch", "main", "--policy", "library"],
    deps,
  );
  expect(errs.join()).toBe("");
  expect(code).toBe(0);
  expect(existsSync(log)).toBe(true);
  expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
}, 100_000);
