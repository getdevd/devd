import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { REPORT, SandboxRepo, TEST_FILE } from "../../helpers/sandbox-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { withoutLiveOutputLine } from "../../helpers/tmp.ts";
import { bothStages } from "../../helpers/two-stage.ts";

// All fixture and verifier git calls have 0.75 s deadlines; commands have 1 s.
// Whole file: one shared template (4 git calls) = 3 s. The existing test commits
// (2 x 0.75 = 1.5 s), runs two verifies (2 x (18 x 0.75 + 4) = 35 s), and
// has 5 s setup/cleanup margin: 41.5 s. The pytest test commits and reads both
// SHAs (3 x 0.75 = 2.25 s), runs four verifies (4 x (18 x 0.75 + 4) = 70 s),
// and has 5 s margin: 77.25 s. Shared afterAll cleanup has another 5 s margin.
// Total: 3 + 41.5 + 77.25 + 5 = 126.75 s, under the 130 s file budget.
// Each verify's 18 git calls include worktree removal and prune. The git inside
// a fixture command shares the command's 1 s process-group deadline.
const COMMAND_TIMEOUT_MS = 1_000;
const GIT_TIMEOUT_MS = 750;
const SLOW = 50_000;
const PYTEST_SLOW = 85_000;

/** Runs `devd verify` on a real repo and returns its exit code and error text. */
async function verify(repo: SandboxRepo, card: string, check: unknown, staticOnly = false) {
  let err = "";
  const never = (what: string) => () => {
    throw new Error(`devd verify never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new SupervisedClock(1_000),
    gitTimeoutMs: GIT_TIMEOUT_MS,
    env: repo.env(),
    cwd: repo.dir,
    out: () => {},
    err: (t) => {
      err += withoutLiveOutputLine(t);
    },
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
  };
  const path = repo.check(check);
  const args = ["verify", "--card", card, "--check", path];
  const code = await (staticOnly ? main(args, deps) : bothStages(args, deps));
  return { code, err };
}

// A base run that ends in reportRun never reaches provingTests. Only reportRun words these
// details; provingTests can only say "unrelated-failure" or "passes-on-base".
const NO_REPORT = "no-proof (absent-report, base)";

const BASE_DIR = String.raw`/\/verify-base\/[^/]+\/t-[^/]+\/checkout$/`;

/** The check command: on HEAD it runs the real test with a report; on the base it runs `onBase`. */
function command(testFile: string, onBase: string): string[] {
  const head = `process.exit(require("node:child_process").spawnSync(process.execPath, ["test", "--reporter=junit", "--reporter-outfile=${REPORT}", ${JSON.stringify(testFile)}], { stdio: "inherit" }).status ?? 1)`;
  const script = `const fs = require("node:fs");\n(async () => {\nif (${BASE_DIR}.test(process.cwd())) {\n${onBase}\n}\n${head};\n})();`;
  return [process.execPath, "-e", script];
}

describe("a base run that ends before provingTests stays no-proof", () => {
  test(
    "no report and a missing import are no-proof with the absent-report subtype",
    async () => {
      const repo = await SandboxRepo.create(GIT_TIMEOUT_MS);
      repo.config({ command_timeout_ms: COMMAND_TIMEOUT_MS });
      repo.writeFix();
      // The module and its test exist on HEAD only, so on the base the import cannot resolve.
      repo.write("src/gone.ts", "export const gone = 1;\n");
      repo.write(
        "test/gone.test.ts",
        'import { expect, test } from "bun:test";\nimport { gone } from "../src/gone.ts";\n\ntest("t", () => {\n  expect(gone).toBe(1);\n});\n',
      );
      await repo.commitTests();
      const marker = join(repo.scratch, "base-ran");
      // Only the base process writes the marker. It records that no report is on disk, then
      // exits without writing one.
      const onBase = `fs.writeFileSync(${JSON.stringify(marker)}, String(fs.existsSync(${JSON.stringify(REPORT)})));\nprocess.exit(0);`;
      const res = await verify(repo, "A-1", {
        fix_check: {
          command: command(TEST_FILE, onBase),
          test_files: [TEST_FILE],
        },
      });
      expect(readFileSync(marker, "utf8")).toBe("false");
      expect(res.code).toBe(1);
      expect(res.err).toContain("no-proof");
      expect(res.err).toContain(NO_REPORT);
      const importMarker = join(repo.scratch, "base-import-ran");
      // Only the base process writes the marker; then its dynamic import fails, no report is
      // written, and the error text goes to stderr.
      const onImport = `fs.writeFileSync(${JSON.stringify(importMarker)}, "ran");\ntry {\nawait import(require("node:path").join(process.cwd(), "src/gone.ts"));\n} catch (e) {\nconsole.error(String(e && e.message));\nprocess.exit(1);\n}`;
      const second = await verify(repo, "A-2", {
        fix_check: {
          command: command("test/gone.test.ts", onImport),
          test_files: ["test/gone.test.ts"],
        },
      });
      expect(readFileSync(importMarker, "utf8")).toBe("ran");
      expect(second.code).toBe(1);
      expect(second.err).toContain("no-proof");
      expect(second.err).toContain(NO_REPORT);
      expect(second.err).not.toMatch(/cannot find module/i);
      expect(second.err).toContain(
        "rerun the fix-check command locally on the indicated checkout to inspect details",
      );
    },
    SLOW,
  );
});

const PYTEST_ID = "test_assert > test_bare_assert";
const PYTEST_FIXTURES = new URL("../../fixtures/junit/", import.meta.url);

function pytestReport(name: string): string {
  const xml = readFileSync(new URL(`pytest-8.3.5-${name}.xml`, PYTEST_FIXTURES), "utf8");
  // A pytest id carries the module, so the passing copy of the test lives in the same module.
  return xml.replace('classname="test_pass"', 'classname="test_assert"');
}

/** Embed the sanitized reports unchanged so both sandbox checkouts can write them. */
function pytestCommand(
  base: string,
  head: string,
  baseReport: string,
  headReport: string,
): string[] {
  const script = `
    const fs = require("node:fs");
    const { execFileSync } = require("node:child_process");
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {encoding: "utf8"}).trim();
    const reports = { [${JSON.stringify(base)}]: ${JSON.stringify(baseReport)}, [${JSON.stringify(head)}]: ${JSON.stringify(headReport)} };
    if (!(sha in reports)) throw new Error("unexpected sandbox commit " + sha);
    fs.writeFileSync(${JSON.stringify(REPORT)}, reports[sha]);
  `;
  return [process.execPath, "-e", script];
}

describe("pytest JUnit fix checks", () => {
  test(
    "judges real pytest assertions and collection errors on base and head",
    async () => {
      const repo = await SandboxRepo.create(GIT_TIMEOUT_MS);
      repo.config({ command_timeout_ms: COMMAND_TIMEOUT_MS });
      await repo.commitFix();
      const [base = "", head = ""] = (await repo.git(["rev-parse", "main", "HEAD"])).split("\n");
      expect(base).not.toBe("");
      expect(head).not.toBe(base);
      const cases: Array<[string, string, string]> = [
        ["bare-assert", "pass", "pass"],
        [
          "bare-assert",
          "bare-assert",
          `these tests do not pass on HEAD: ${PYTEST_ID} (assertion-failure)`,
        ],
        ["mixed-collection", "pass", "no proof: base run: the report has unrelated failures"],
        ["collection-error", "pass", "no proof: base run: the report has unrelated failures"],
      ];
      for (const [i, [baseFixture, headFixture, expected]] of cases.entries()) {
        const res = await verify(
          repo,
          `A-${i + 3}`,
          {
            fix_check: {
              command: pytestCommand(
                base,
                head,
                pytestReport(baseFixture),
                pytestReport(headFixture),
              ),
              test_files: [TEST_FILE],
            },
          },
          true,
        );
        if (expected === "pass") expect(res).toEqual({ code: 0, err: "" });
        else {
          expect(res.code).toBe(1);
          expect(res.err).toContain(expected);
        }
      }
    },
    PYTEST_SLOW,
  );
});
