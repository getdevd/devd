import { describe, expect, test } from "bun:test";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { type SourceFile, SourceScan } from "../../helpers/source-scan.ts";

const SOURCES = SourceScan.read(REPO_ROOT, "src");

const namesCodex = (argv0: string) => /(^|\/)codex$/.test(argv0);

const engineerSites = new Map([
  ["src/sessions/codex/login.ts", 1],
  // Runs repository commands under the sandbox without starting a model session.
  ["src/sessions/codex/verify-command.ts", 1],
  // The sandbox call of the Codex Engineer check, shared by a start and `devd doctor`.
  ["src/sessions/codex/engineer-check.ts", 1],
  // Asks a Codex app-server for the trust state of the hooks; no model session starts.
  ["src/sessions/codex/hooks.ts", 1],
]);

/** Processes that start Codex beyond the reviewer and shared Engineer readiness checks. */
function offenders(files: readonly SourceFile[]): string[] {
  const scan = new SourceScan(files);
  return scan.files
    .filter((f) => !f.startsWith("src/gates/review/"))
    .flatMap((f) =>
      scan
        .starts(f)
        .filter(namesCodex)
        .slice(engineerSites.get(f) ?? 0)
        .map((s) => `${f}: ${s}`),
    );
}

/**
 * Forms a start of codex can take outside the gate. Each is added to the real source
 * tree on its own, and the scan must name it.
 */
const PROHIBITED: Record<string, SourceFile[]> = {
  "a literal argv[0]": [{ rel: "src/cli/x.ts", text: 'run({ cmd: "codex", args: [] });' }],
  "a same-file constant": [
    { rel: "src/cli/x.ts", text: 'const TOOL = "codex";\nrun({ cmd: TOOL, args: [] });' },
  ],
  "an alias of a constant": [
    {
      rel: "src/cli/x.ts",
      text: 'const TOOL = "codex";\nconst exe = TOOL;\nconst req = { cmd: exe };\nrun(req);',
    },
  ],
  "a constant imported from another module, renamed": [
    { rel: "src/cli/names.ts", text: 'export const REVIEWER = "/usr/local/bin/codex";' },
    {
      rel: "src/cli/x.ts",
      text: 'import { REVIEWER as bin } from "./names.ts";\nrun({ cmd: bin, args: ["exec"] });',
    },
  ],
  "a constant re-exported under another name": [
    { rel: "src/core/a.ts", text: 'const c = "codex";\nexport { c as reviewerBin };' },
    {
      rel: "src/ship/x.ts",
      text: `import { reviewerBin } from "../core/a.ts";\nawait run({ cmd: \`\${reviewerBin}\` });`,
    },
  ],
  "an object constant's property": [
    {
      rel: "src/cli/x.ts",
      text: 'const TOOLS = { reviewer: "codex" } as const;\nrun({ cmd: TOOLS.reviewer });',
    },
  ],
  "a spread argv array": [
    {
      rel: "src/cli/x.ts",
      text: 'const argv = ["codex", "exec"];\nBun.spawn([...argv]);\nrun({ cmd: argv[0] });',
    },
  ],
  "a shell wrapper": [
    { rel: "src/cli/x.ts", text: 'run({ cmd: "sh", args: ["-c", "cd /w && codex exec -"] });' },
  ],
  "a shell wrapper with an imported command line": [
    { rel: "src/cli/lines.ts", text: 'export const LINE = "exec codex exec";' },
    {
      rel: "src/cli/x.ts",
      text: 'import { LINE } from "./lines.ts";\nBun.spawn(["/bin/bash", "-lc", LINE]);',
    },
  ],
};

describe("Codex process boundary", () => {
  test("only review, Engineer readiness checks and the verification sandbox start Codex directly", () => {
    expect(offenders(SOURCES)).toEqual([]);
  });

  test("the scan finds the codex start inside src/gates/review/ and other starts elsewhere", () => {
    const scan = new SourceScan(SOURCES);
    const inGate = scan.files
      .filter((f) => f.startsWith("src/gates/review/"))
      .flatMap((f) => scan.starts(f));
    expect(inGate.filter(namesCodex)).toHaveLength(1);
    for (const [file, count] of engineerSites)
      expect(scan.starts(file).filter(namesCodex)).toHaveLength(count);
    expect(scan.starts("src/core/run.ts")).toContain("req.cmd");
  });

  test("a comment or a plain string that names codex is not a start", () => {
    const files = [
      ...SOURCES,
      {
        rel: "src/cli/x.ts",
        text: '// run({ cmd: "codex" })\nconst help = "run codex by hand";\nconsole.log(help);',
      },
    ];
    expect(offenders(files)).toEqual([]);
  });

  for (const [form, fixture] of Object.entries(PROHIBITED)) {
    test(`a codex start outside the gate is caught: ${form}`, () => {
      const found = offenders([...SOURCES, ...fixture]);
      expect(found.length).toBeGreaterThan(0);
      // Only the added files are named: the real tree stays clean.
      expect(found.filter((o) => !fixture.some((f) => o.startsWith(f.rel)))).toEqual([]);
    });
  }
});
