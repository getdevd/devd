/**
 * Only src/vcs/ talks to GitHub: no process start outside it names gh as argv[0] (or
 * runs gh through a shell), and no file outside it names the GitHub API.
 */
import { describe, expect, test } from "bun:test";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { type SourceFile, SourceScan } from "../../helpers/source-scan.ts";

const SOURCES = SourceScan.read(REPO_ROOT, "src");

const inVcs = (rel: string) => rel.startsWith("src/vcs/");
const namesGh = (argv0: string) => /(^|\/)gh$/.test(argv0);
const namesGithubApi = (value: string) =>
  /api\.github\.com|@octokit\/|\bgraphql\.github/.test(value);

/** Process starts outside src/vcs/ that name gh, as "file: argv0". */
function ghStarts(scan: SourceScan): string[] {
  return scan.files
    .filter((f) => !inVcs(f))
    .flatMap((f) =>
      scan
        .starts(f)
        .filter(namesGh)
        .map((s) => `${f}: ${s}`),
    );
}

/** An argv that calls the REST or GraphQL API through `gh api`. */
const ghApiArgv = (argv: readonly (string | null)[]) =>
  argv.some((a, i) => a === "api" && /^(repos|graphql)/.test(argv[i + 1] ?? ""));

/**
 * Files outside src/vcs/ that load an Octokit client, hold a GitHub API host in a
 * string, or build a `gh api` argv.
 */
function githubApi(scan: SourceScan): string[] {
  return scan.files.filter(
    (f) =>
      !inVcs(f) &&
      (scan.imports(f).some(namesGithubApi) ||
        scan.strings(f).some(namesGithubApi) ||
        scan.arrays(f).some(ghApiArgv)),
  );
}

const PROHIBITED: { form: string; files: SourceFile[]; check: (scan: SourceScan) => string[] }[] = [
  {
    form: "gh through an imported, renamed constant",
    files: [
      { rel: "src/core/tools.ts", text: 'export const HOST_CLI = "/usr/bin/gh";' },
      {
        rel: "src/ship/x.ts",
        text: 'import { HOST_CLI as cli } from "../core/tools.ts";\nrun({ cmd: cli, args: ["pr"] });',
      },
    ],
    check: ghStarts,
  },
  {
    form: "gh through an alias",
    files: [
      { rel: "src/ship/x.ts", text: 'const G = "gh";\nconst g = G;\nBun.spawn([g, "api"]);' },
    ],
    check: ghStarts,
  },
  {
    form: "gh through a shell wrapper",
    files: [
      { rel: "src/ship/x.ts", text: 'run({ cmd: "bash", args: ["-c", "gh pr merge 1 | cat"] });' },
    ],
    check: ghStarts,
  },
  {
    form: "the API host built from parts",
    files: [
      {
        rel: "src/ship/x.ts",
        text: `const H = "api.github";\nfetch(\`https://\${H}.com/repos/x/y\`);`,
      },
    ],
    check: githubApi,
  },
  {
    form: "a gh api argv with an imported endpoint",
    files: [
      { rel: "src/core/paths.ts", text: 'export const PULLS = "repos/x/y/pulls";' },
      {
        rel: "src/ship/x.ts",
        text: 'import { PULLS } from "../core/paths.ts";\nconst argv = ["api", PULLS];\nrun({ cmd: bin, args: argv });',
      },
    ],
    check: githubApi,
  },
  {
    form: "an Octokit client loaded through a constant",
    files: [{ rel: "src/ship/x.ts", text: 'const P = "@octokit/rest";\nawait import(P);' }],
    check: githubApi,
  },
];

describe("only vcs/ talks to GitHub", () => {
  const scan = new SourceScan(SOURCES);

  test("no process start outside src/vcs/ names gh as argv[0]", () => {
    expect(ghStarts(scan)).toEqual([]);
  });

  test("no file outside src/vcs/ names the GitHub API", () => {
    expect(scan.files.filter((f) => !inVcs(f)).length).toBeGreaterThan(0);
    expect(githubApi(scan)).toEqual([]);
  });

  test("the scan finds the gh start inside src/vcs/", () => {
    const starts = scan.files.filter(inVcs).flatMap((f) => scan.starts(f));
    expect(starts.filter(namesGh)).toHaveLength(1);
  });

  for (const p of PROHIBITED) {
    test(`a prohibited form is caught: ${p.form}`, () => {
      const found = p.check(new SourceScan([...SOURCES, ...p.files]));
      expect(found.length).toBeGreaterThan(0);
      // Only the added files are named: the real tree stays clean.
      expect(found.filter((o) => !p.files.some((f) => o.startsWith(f.rel)))).toEqual([]);
    });
  }
});
