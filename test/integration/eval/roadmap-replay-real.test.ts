import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Five CLI runs of at most 15 s each (75 s), plus six fixture repos: inside the 90 s file budget.
const RUN_MS = 15_000;
setDefaultTimeout(85_000);

const PASSING = `import { expect, test } from "bun:test";\ntest("ok", () => expect(1).toBe(1));\n`;
const card = (repo: string) => `## Goal

The api answers.

## Acceptance criteria

C1 | kind: unit | repo: ${repo} | run: \`bun test\` | assert: The api tests pass; exit code 0.
`;

/** A repo with a base commit and a landed commit; \`passing\` adds a passing test at landed. */
async function fixtureRepo(passing: boolean) {
  const repo = await GitRepo.create({ "README.md": "base\n" });
  const base = await repo.git(["rev-parse", "HEAD"]);
  repo.write(passing ? "ok.test.ts" : "NOTES.md", passing ? PASSING : "landed\n");
  await repo.commitAll("landed");
  return { dir: repo.dir, base, landed: await repo.git(["rev-parse", "HEAD"]) };
}

/** Runs `devd eval roadmap-replay` on a set of two repos; `webSetup` is the setup of web. */
async function replay(webSetup: string[], checkRepo = "api", capped = false) {
  const api = await fixtureRepo(true);
  const web = await fixtureRepo(false);
  const home = tempDir();
  const set = join(home, "evals", "roadmap-replay", "t");
  mkdirSync(join(set, "cases"), { recursive: true });
  writeFileSync(
    join(set, "cases", "routing.json"),
    JSON.stringify({
      version: 1,
      name: "routing",
      brief: "The api answers.",
      repos: [
        { name: "api", clone: api.dir, base: api.base, landed: api.landed },
        { name: "web", clone: web.dir, base: web.base, landed: web.landed, setup: webSetup },
      ],
      reference: { run: "bun test", pass: "exit code 0", repo: "api" },
    }),
  );
  // A `claude` that writes one card file beside its working folder, as the skill does.
  // It also records its folder and prompt, and writes a probe file into each repo folder the prompt names.
  const bin = tempDir();
  const seen = join(tempDir(), "seen");
  writeFileSync(
    join(bin, "claude"),
    [
      "#!/usr/bin/env bash",
      `pwd >${seen}.cwd`,
      `echo "$@" >${seen}.args`,
      ...(capped ? ["echo 'Error: Reached max turns (40)'", "exit 1"] : []),
      `cat >${seen}.prompt`,
      `grep -E '^- [a-z]+: ' ${seen}.prompt | while IFS= read -r l; do`,
      `  d="$(echo "$l" | cut -d' ' -f3-)"; n="$(echo "$l" | cut -d' ' -f2 | tr -d :)"`,
      '  echo x >"$d/probe.txt"',
      `  echo "$n $(ls "$d" | tr '\\n' ' ')" >>${seen}.ls`,
      "done",
      "mkdir -p ../roadmap-cards",
      "cat >../roadmap-cards/c.md <<'CARD'",
      `${card(checkRepo)}CARD`,
      "",
    ].join("\n"),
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
      ROLE_FILE,
      "--home",
      home,
    ],
    purpose: "test: devd eval roadmap-replay",
    timeoutMs: RUN_MS,
    env: childEnv(home, { PATH: withPath(bin) }),
  });
  const results = readdirSync(join(set, "results")).map((f) =>
    readFileSync(join(set, "results", f), "utf8"),
  );
  return { res, results, seen, clones: [api.dir, web.dir] };
}

const ROLE_FILE = join(REPO_ROOT, "roles", "planner.md");

describe("devd eval roadmap-replay with real repos", () => {
  test("the skill gets a scratch worktree of every repo at base, and no real clone path", async () => {
    const { res, seen, clones } = await replay([]);
    expect(res.exitCode).toBe(0);
    const cwd = readFileSync(`${seen}.cwd`, "utf8").trim();
    const prompt = readFileSync(`${seen}.prompt`, "utf8");
    const named = [...prompt.matchAll(/^- (api|web): (.*)$/gm)].map((m) => [m[1], m[2]]);
    expect(named.map((n) => n[0])).toEqual(["api", "web"]);
    const scratch = dirname(cwd);
    expect(named[0]?.[1]).toBe(cwd);
    for (const [, dir] of named) {
      expect(dir?.startsWith(`${scratch}/`)).toBe(true);
    }
    // At base: each folder held README.md and not the landed test file.
    const ls = readFileSync(`${seen}.ls`, "utf8");
    expect(ls).toContain("api README.md");
    expect(ls).toContain("web README.md");
    expect(ls).not.toContain("ok.test.ts");
    for (const clone of clones) {
      expect(prompt).not.toContain(clone);
      expect(existsSync(join(clone, "probe.txt"))).toBe(false);
    }
  });

  test("a check runs in the repo it names, from a real worktree", async () => {
    const { res, results, seen } = await replay([]);
    expect(res.exitCode).toBe(0);
    // The agent gets the Planner role file as its system prompt, and no plugin.
    const args = readFileSync(`${seen}.args`, "utf8");
    expect(args).toContain(`--append-system-prompt-file ${ROLE_FILE}`);
    expect(args).not.toContain("--plugin-dir");
    expect(results).toHaveLength(1);
    expect(JSON.parse(results[0] ?? "{}").results[0]).toMatchObject({
      passed: true,
      control: { base: false, landed: true },
      checks: [{ replayable: true, base: false, landed: true }],
    });
  });

  test("a run that reaches the turn cap is a failed run, and claude gets the cap", async () => {
    const { res, results, seen } = await replay([], "api", true);
    expect(readFileSync(`${seen}.args`, "utf8")).toContain("--max-turns 40");
    expect(res.exitCode).toBe(1);
    expect(JSON.parse(results[0] ?? "{}").results[0]).toEqual({
      case: "routing.json",
      error: "the run reached 40 turns",
    });
  });

  test("the same check with repo: web fails at both commits: exit 1", async () => {
    const { res, results } = await replay([], "web");
    expect(res.exitCode).toBe(1);
    expect(JSON.parse(results[0] ?? "{}").results[0]).toMatchObject({
      passed: false,
      control: { base: false, landed: true },
      checks: [{ replayable: true, base: false, landed: false }],
    });
  });

  test("a setup that fails in web is a case error: exit 2", async () => {
    const { res, results } = await replay(["false"]);
    expect(res.exitCode).toBe(2);
    expect(results[0]).toContain("setup of web failed");
  });
});
