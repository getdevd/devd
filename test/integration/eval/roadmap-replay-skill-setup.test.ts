import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Longest chain of waits in one test: one CLI run of 15 s plus git fixtures: inside the 30 s
// file budget.
const RUN_MS = 15_000;
setDefaultTimeout(25_000);

const PASSING = `import { expect, test } from "bun:test";\ntest("ok", () => expect(1).toBe(1));\n`;
const CARD = `## Goal

The api answers.

## Acceptance criteria

C1 | kind: unit | repo: api | tools: bun | assert: The api tests pass.
   run: \`bun test\`
   pass: exit code 0
   tools: bun
   repo: api
`;

/** Runs `devd eval roadmap-replay` on the named repos; `setup` is the setup of each, by name. */
async function replay(names: string[], setup: (name: string, log: string) => string[]) {
  const home = tempDir();
  const log = join(tempDir(), "setup.log");
  const seen = join(tempDir(), "seen.txt");
  const repos = [];
  for (const name of names) {
    const repo = await GitRepo.create({ "README.md": "base\n" });
    const base = await repo.git(["rev-parse", "HEAD"]);
    repo.write("ok.test.ts", PASSING);
    await repo.commitAll("landed");
    const landed = await repo.git(["rev-parse", "HEAD"]);
    repos.push({ name, clone: repo.dir, base, landed, setup: setup(name, log) });
  }
  const set = join(home, "evals", "roadmap-replay", "t");
  mkdirSync(join(set, "cases"), { recursive: true });
  writeFileSync(
    join(set, "cases", "skill-setup.json"),
    JSON.stringify({
      version: 1,
      name: "skill-setup",
      brief: "The api answers.",
      repos,
      reference: { run: "bun test", pass: "exit code 0", repo: "api" },
    }),
  );
  // The fake skill lists the marker files of every scratch worktree before it writes its card.
  const bin = tempDir();
  writeFileSync(
    join(bin, "claude"),
    `#!/usr/bin/env bash
cat >/dev/null
for d in "$PWD" ../repos/*; do echo "$d: $(cd "$d" && ls | grep '^marker-' | tr '\\n' ' ')" >>${seen}; done
mkdir -p ../roadmap-cards
cat >../roadmap-cards/c.md <<'CARD'
${CARD}CARD
`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  const res = await exec({
    cmd: process.execPath,
    args: [
      join(REPO_ROOT, "src", "cli", "main.ts"),
      "eval",
      "roadmap-replay",
      "--set",
      "t",
      "--role-file",
      bin,
      "--home",
      home,
    ],
    purpose: "test: devd eval roadmap-replay",
    timeoutMs: RUN_MS,
    env: childEnv(home, { PATH: withPath(bin) }),
  });
  const files = readdirSync(join(set, "results"));
  const text = readFileSync(join(set, "results", files[0] ?? ""), "utf8");
  const lines = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n") : []);
  return { res, text, seen: lines(seen), log: lines(log) };
}

const marker = (name: string, log: string) => [
  "bash",
  "-c",
  `touch marker-${name}; echo "$PWD" >>${log}`,
];

describe("the setup of a roadmap replay case in the skill's worktrees", () => {
  test("each skill worktree holds its own repo's marker and runs setup once", async () => {
    const { res, seen, log } = await replay(["api", "web"], marker);
    expect(res.exitCode).toBe(0);
    expect(seen).toHaveLength(2);
    expect(seen.find((l) => l.includes("/work:"))).toMatch(/: marker-api\s*$/);
    expect(seen.find((l) => l.includes("/repos/web:"))).toMatch(/: marker-web\s*$/);
    // One run in each repo's skill worktree; the grader's own worktrees still run it.
    const skill = log.filter((d) => d.includes("/.devd/tmp/roadmap-eval/"));
    expect(
      skill.map((d) => d.replace(/^.*\/tmp\/roadmap-eval\/[^/]*\/[^/]*\//, "")).sort(),
    ).toEqual(["repos/web", "work"]);
    for (const name of ["api", "web"])
      expect(
        log.some((d) => d.includes("/.devd/tmp/roadmap-replay/") && d.includes(`/${name}-`)),
      ).toBe(true);
  });

  test("a failing skill setup ends the case with the setup error", async () => {
    const { res, text, seen } = await replay(["api"], () => [
      "bash",
      "-c",
      "echo boom >&2; exit 3",
    ]);
    expect(res.exitCode).toBe(2);
    expect(seen).toHaveLength(0);
    const error: string = JSON.parse(text).results[0].error;
    expect(error).toContain("setup command failed: bash -c echo boom >&2; exit 3");
    expect(error).toContain("exit 3");
    expect(error).toContain("boom");
  });

  test("a case with no setup adds the worktree and runs nothing", async () => {
    const { res, seen, log } = await replay(["api"], () => []);
    expect(res.exitCode).toBe(0);
    expect(seen[0]).toMatch(/: *$/);
    expect(log).toHaveLength(0);
  });
});
