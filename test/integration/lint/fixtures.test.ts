/**
 * One fixture per lint check. Each builds a minimal temp git repo (the check's real config
 * and a few stand-in files), adds its bad files, runs only the check it targets and proves that the
 * check fails, naming the file and the violation. Every lint here gets a controlled `bun audit` (recorded responses).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type AuditStub, auditStub, RECORDINGS } from "../../helpers/audit-stub.ts";
import {
  type Check,
  FixtureRepo,
  FULL_LINT_MS,
  GIT_MS,
  JobGroup,
} from "../../helpers/fixture-repo.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

type Case = {
  readonly name: string;
  readonly check: Check;
  /** The recorded `bun audit` response the lint gets (default: the clean one). */
  readonly replay?: string;
  readonly apply: (repo: FixtureRepo, signal: AbortSignal) => Promise<void> | void;
  /** Strings the lint output must contain: the bad file and the violation. */
  readonly expect: readonly (string | RegExp)[];
};

/** Makes the entry point import `spec` for its side effect, so knip sees the file used. */
function importFromMain(repo: FixtureRepo, spec: string): void {
  const main = repo.read("src/cli/main.ts");
  repo.write(
    "src/cli/main.ts",
    main.replace("#!/usr/bin/env bun\n", `#!/usr/bin/env bun\nimport "${spec}";\n`),
  );
}

function addDependency(repo: FixtureRepo, name: string, version: string): void {
  const pkg = JSON.parse(repo.read("package.json"));
  pkg.dependencies = { ...pkg.dependencies, [name]: version };
  repo.write("package.json", `${JSON.stringify(pkg, null, 2)}\n`);
}

const TANGLED = `function tangled(values: number[]): number {
  let total = 0;
  for (const v of values) {
    if (v > 0) {
      if (v % 2 === 0) {
        for (let i = 0; i < v; i++) {
          if (i % 3 === 0 && i % 5 === 0) {
            total += i;
          } else if (i % 7 === 0 || i % 11 === 0) {
            total -= i;
          } else {
            while (total > 1000) {
              if (total % 13 === 0) break;
              total -= 13;
            }
          }
        }
      } else if (v % 3 === 0) {
        total += v;
      }
    }
  }
  return total;
}

console.log(tangled([1, 2, 3]));
`;

/**
 * One fixed GitHub token shape, put together at test time from fragments so the whole
 * token never appears in this repo's files. The same inert token every run, with
 * enough mixed characters to pass the detector's entropy check.
 */
const FAKE_GITHUB_TOKEN = ["gh", "p_", "R7uQ2mZx", "9LkT4bWv", "N1cY8sPe", "H3jD6fGa", "0Ko5"].join(
  "",
);
const CASES: readonly Case[] = [
  {
    name: "tsc: a type error",
    check: "tsc",
    apply: (repo) => {
      repo.write(
        "src/cli/bad-types.ts",
        'const count: number = "not a number";\nconsole.log(count);\n',
      );
      importFromMain(repo, "./bad-types.ts");
    },
    expect: ["src/cli/bad-types.ts", "TS2322"],
  },
  {
    name: "biome: a function over the complexity limit",
    check: "biome",
    apply: (repo) => {
      repo.write("src/cli/too-complex.ts", TANGLED);
      importFromMain(repo, "./too-complex.ts");
    },
    expect: ["src/cli/too-complex.ts", "noExcessiveCognitiveComplexity"],
  },
  {
    name: "biome: a test file that calls setTimeout",
    check: "biome",
    apply: (repo) => {
      repo.write(
        "test/bad-timer.test.ts",
        'import { expect, test } from "bun:test";\n\ntest("waits", async () => {\n  await new Promise((resolve) => setTimeout(resolve, 10));\n  expect(1).toBe(1);\n});\n',
      );
    },
    expect: ["test/bad-timer.test.ts", "noRestrictedGlobals", "setTimeout"],
  },
  {
    name: "biome: `as const` outside a parser file",
    check: "biome",
    apply: (repo) => {
      repo.write(
        "src/cli/modes.ts",
        'const MODES = ["fast", "slow"] as const;\n\nconsole.log(MODES[0]);\n',
      );
      importFromMain(repo, "./modes.ts");
    },
    expect: ["src/cli/modes.ts", "Type assertions with `as` are only allowed in parser files"],
  },
  {
    name: "knip: an unused export",
    check: "knip",
    apply: (repo) => {
      repo.write(
        "src/cli/extra.ts",
        'export function used(): string {\n  return "used";\n}\n\nexport const unusedThing = 1;\n',
      );
      repo.write(
        "src/cli/extra-user.ts",
        'import { used } from "./extra.ts";\n\nconsole.log(used());\n',
      );
      importFromMain(repo, "./extra-user.ts");
    },
    expect: ["Unused exports", /unusedThing\s.*src\/cli\/extra\.ts/],
  },
  {
    name: "knip: an unused file",
    check: "knip",
    apply: (repo) => {
      repo.write("src/cli/orphan.ts", 'console.log("nobody imports me");\n');
    },
    expect: ["Unused files", "src/cli/orphan.ts"],
  },
  {
    name: "knip: an unused dependency in package.json",
    check: "knip",
    apply: (repo) => addDependency(repo, "picomatch", "4.0.7"),
    expect: ["Unused dependencies", /picomatch\s+package\.json/],
  },
  {
    name: "dependency-cruiser: a core file importing trackers/",
    check: "dependency-cruiser",
    apply: (repo) => {
      repo.write("src/trackers/fixture.ts", 'export const trackerName = "linear";\n');
      repo.write(
        "src/core/uses-tracker.ts",
        'import { trackerName } from "../trackers/fixture.ts";\n\nconsole.log(trackerName);\n',
      );
      importFromMain(repo, "../core/uses-tracker.ts");
    },
    expect: ["core-imports-no-other-src", "src/core/uses-tracker.ts", "src/trackers/fixture.ts"],
  },
  {
    name: "dependency-cruiser: a file outside trackers/ importing @linear/sdk",
    check: "dependency-cruiser",
    apply: (repo) => {
      // @linear/sdk is a real dependency, so tsc and knip resolve it and only the import
      // rule can object. Nothing is written under node_modules/: its entries are links
      // to the real packages, and a write there would change the real install.
      repo.write(
        "src/cli/linear-client.ts",
        'import { LinearClient } from "@linear/sdk";\n\nconsole.log(typeof new LinearClient({ apiKey: "" }));\n',
      );
      importFromMain(repo, "./linear-client.ts");
    },
    expect: ["linear-sdk-only-in-trackers", "src/cli/linear-client.ts", "@linear/sdk"],
  },
  {
    name: "dependency-cruiser: an import cycle",
    check: "dependency-cruiser",
    apply: (repo) => {
      repo.write(
        "src/cli/cycle-a.ts",
        'import { b } from "./cycle-b.ts";\n\nexport function a(n: number): number {\n  return n <= 0 ? 0 : b(n - 1);\n}\n',
      );
      repo.write(
        "src/cli/cycle-b.ts",
        'import { a } from "./cycle-a.ts";\n\nexport function b(n: number): number {\n  return n <= 0 ? 1 : a(n - 1);\n}\n',
      );
      repo.write(
        "src/cli/cycle-user.ts",
        'import { a } from "./cycle-a.ts";\n\nconsole.log(a(3));\n',
      );
      importFromMain(repo, "./cycle-user.ts");
    },
    expect: ["no-circular", "src/cli/cycle-a.ts", "src/cli/cycle-b.ts"],
  },
  {
    name: "shellcheck: an unquoted variable",
    check: "shellcheck",
    apply: (repo) => {
      repo.write("scripts/bad.sh", "#!/usr/bin/env bash\ntarget=$1\nls $target\n");
    },
    expect: ["scripts/bad.sh", "SC2086"],
  },
  {
    name: "gitleaks: a fake secret in a temp commit",
    check: "gitleaks",
    apply: async (repo, signal) => {
      repo.write("notes/leak.txt", `deploy token ${FAKE_GITHUB_TOKEN}\n`);
      await repo.commitAll("fixture: add a fake secret", signal);
    },
    expect: ["notes/leak.txt", "github-pat"],
  },
];

/** Each bad case fails exactly its check: the controlled audit and a hygiene rule too. */
const MORE_CASES: readonly Case[] = [
  {
    name: "dependency-cruiser: a unit test importing node:child_process",
    check: "dependency-cruiser",
    apply: (repo) => {
      repo.write(
        "test/unit/direct.test.ts",
        'import { spawn } from "node:child_process";\n\nconsole.log(spawn);\n',
      );
    },
    expect: ["unit-no-process-modules", "test/unit/direct.test.ts"],
  },
  {
    name: "dependency-cruiser: a unit test importing child_process under another name",
    check: "dependency-cruiser",
    apply: (repo) => {
      repo.write(
        "test/unit/aliased.test.ts",
        'import { spawn as start } from "child_process";\n\nconsole.log(start);\n',
      );
    },
    expect: ["unit-no-process-modules", "test/unit/aliased.test.ts"],
  },
  {
    name: "dependency-cruiser: a unit test reaching node:net through a helper",
    check: "dependency-cruiser",
    apply: (repo) => {
      repo.write(
        "test/helpers/listener.ts",
        'import { createServer } from "node:net";\n\nexport const listen = createServer;\n',
      );
      repo.write(
        "test/unit/indirect.test.ts",
        'import { listen } from "../helpers/listener.ts";\n\nconsole.log(listen);\n',
      );
    },
    expect: ["unit-no-process-modules", "test/unit/indirect.test.ts"],
  },
  {
    name: "dependency-cruiser: a unit test reaching the spawn helper through a re-export",
    check: "dependency-cruiser",
    apply: (repo) => {
      repo.write("test/unit/starter.ts", 'export { exec as start } from "../helpers/cli.ts";\n');
      repo.write(
        "test/unit/reexport.test.ts",
        'import { start } from "./starter.ts";\n\nconsole.log(start);\n',
      );
    },
    expect: ["unit-no-spawn-helpers", "test/unit/reexport.test.ts"],
  },
  {
    name: "audit: a recorded high-severity advisory fails only the audit check",
    check: "audit",
    replay: join(RECORDINGS, "vulnerable"),
    apply: () => {},
    expect: ["minimist@1.2.0", "GHSA-xvch-5gv4-984h"],
  },
  {
    name: "test-tiers: a test file outside the tiers",
    check: "test-tiers",
    apply: (repo) => repo.write("test/stray/x.test.ts", "export {};\n"),
    expect: ["test/stray/x.test.ts: a test file outside test/unit/ and test/integration/"],
  },
  {
    name: "test-tiers: an integration file without a budget",
    check: "test-tiers",
    apply: (repo) => repo.write("test/integration/unbudgeted.test.ts", "export {};\n"),
    expect: ["test/integration/unbudgeted.test.ts: no row in manifest.json"],
  },
  {
    name: "test-tiers: a budget over the tier's deadline",
    check: "test-tiers",
    apply: (repo) => {
      const rows = JSON.parse(repo.read("test/integration/manifest.json"));
      rows[0].budget_s = 131;
      repo.write("test/integration/manifest.json", JSON.stringify(rows));
    },
    expect: [/manifest\.json: \S+ has 131 s, over the 130 s tier/],
  },
  {
    name: "test-tiers: a budget row that is a unit test file",
    check: "test-tiers",
    apply: (repo) => {
      const table = JSON.parse(repo.read("test/integration/budgets-4core.json"));
      table["test/unit/lint/x.test.ts"] = { old: 1, p95_ms: 100, new: 1 };
      repo.write("test/integration/budgets-4core.json", JSON.stringify(table));
    },
    expect: ["budgets-4core.json: row test/unit/lint/x.test.ts is not an integration file"],
  },
];

// Each run builds its own minimal tree (test/helpers/fixture-tree.ts): the check's real config
// and a few stand-in files, not a copy of the repo. One lint per check runs at the same time, at
// most RUNNING_AT_ONCE of them, and no tree needs a reset. The tests below only read each run's
// result. No check here needs repo-wide context: each judges only the files it is given.
const CLEANUP_MS = 15_000;
/** createMinimal(): init, add and commit, plus the tree. */
const SETUP_MS = 3 * GIT_MS + 15_000;
/** How many lints run together: enough to use the cores, few enough not to starve a loaded host. */
const RUNNING_AT_ONCE = 4;

const repos: FixtureRepo[] = [];

/** The controlled audit for a lint: its dir lasts until the file ends. */
function auditFor(recording: string): AuditStub {
  return auditStub(
    recording,
    lastingTempDir("devd-audit-stub-", () => {}),
  );
}

type Run = { code: number | null; output: string; checks: Record<string, string> };

/** Every lint job of the file: stopping it kills the children they started. */
const group = new JobGroup();
let free = RUNNING_AT_ONCE;
const waiting: (() => void)[] = [];

/** Runs `job` once one of the RUNNING_AT_ONCE slots is free. */
async function inSlot<T>(signal: AbortSignal, job: () => Promise<T>): Promise<T> {
  if (free === 0) await new Promise<void>((resolve) => waiting.push(resolve));
  else free--;
  try {
    if (signal.aborted) throw new Error("the file ended before this lint started");
    return await job();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else free++;
  }
}

/** A fresh minimal tree for `check`, with `prepare` applied, then linted. */
function lintCopy(
  recording: string,
  check: Check,
  prepare: (repo: FixtureRepo, signal: AbortSignal) => Promise<void>,
): Promise<Run> {
  return group.start((signal) =>
    inSlot(signal, async () => {
      const repo = await FixtureRepo.createMinimal(check, signal);
      repos.push(repo);
      await prepare(repo, signal);
      return repo.lint(auditFor(recording), [check], signal);
    }),
  );
}

/** Applies all of a check's bad files in a fresh copy and lints only that check. */
function lintBad(check: Check, cases: readonly Case[]): Promise<Run> {
  const replay = cases.find((c) => c.replay !== undefined)?.replay;
  return lintCopy(replay ?? join(RECORDINGS, "clean"), check, async (repo, signal) => {
    for (const c of cases) await c.apply(repo, signal);
  });
}

const all = [...CASES, ...MORE_CASES];
const checks = [...new Set(all.map((c) => c.check))];

// Stopping the group first kills every child still running (create, git, prepare, lint) and
// keeps the queued runs from starting; it then waits until every run has settled. Only then
// are the copies removed.
afterAll(async () => {
  await group.stop();
  for (const repo of repos) repo.remove();
}, FULL_LINT_MS + CLEANUP_MS);

// One concurrent test per check, each on its own copy. The slots keep at most
// RUNNING_AT_ONCE lints alive, so a test's deadline holds the wait for a slot.
// One check (test-tiers) runs its lint twice, in turn, in its slot.
const TEST_MS = (Math.ceil(checks.length / RUNNING_AT_ONCE) + 1) * (SETUP_MS + FULL_LINT_MS);

describe("lint fixtures: each check fails alone on its bad file", () => {
  // One lint run per check, with all of that check's bad files at once: the run must
  // fail that check and name every file and violation.
  for (const check of checks) {
    const cases = all.filter((c) => c.check === check);
    // hygiene-allow heavy-concurrent: inSlot keeps at most RUNNING_AT_ONCE lints alive at a time.
    test.concurrent(
      `${check} fails on each of: ${cases.map((c) => c.name.replace(/^[\w-]+: /, "")).join("; ")}`,
      async () => {
        const result = await lintBad(check, cases);
        expect(result.checks).toEqual({ [check]: "FAIL" });
        expect(result.code).not.toBe(0);
        for (const needle of cases.flatMap((c) => c.expect)) {
          if (typeof needle === "string") expect(result.output).toContain(needle);
          else expect(result.output).toMatch(needle);
        }
        if (check === "test-tiers") {
          // The same lint on the unchanged table, after the bad run in this slot: it must pass.
          const valid = await lintBad(check, []);
          expect(valid.output).not.toContain("budgets-4core.json");
          expect(valid.checks).toEqual({ [check]: "PASS" });
          expect(valid.code).toBe(0);
        }
      },
      TEST_MS,
    );
  }
});
