/**
 * Only src/trackers/ talks to Linear. dependency-cruiser checks the imports during
 * lint; this test also catches the API host written or built as a string, a require()
 * or a dynamic import of the SDK, and any Linear MCP client, which an import rule on
 * @linear/sdk would not see.
 */
import { describe, expect, test } from "bun:test";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { type SourceFile, SourceScan } from "../../helpers/source-scan.ts";

const SOURCES = SourceScan.read(REPO_ROOT, "src");

const inTrackers = (rel: string) => rel.startsWith("src/trackers/");
const namesLinear = (value: string) => /@linear\/sdk|api\.linear\.app/.test(value);

/** Files outside trackers/ that load the SDK or hold the API host in a string. */
function linearOutside(scan: SourceScan): string[] {
  return scan.files.filter(
    (f) =>
      !inTrackers(f) && (scan.imports(f).some(namesLinear) || scan.strings(f).some(namesLinear)),
  );
}

/** Files that load an MCP client. */
function mcpClients(scan: SourceScan): string[] {
  return scan.files.filter((f) => scan.imports(f).some((s) => /mcp|modelcontextprotocol/i.test(s)));
}

const PROHIBITED: { form: string; files: SourceFile[]; check: (scan: SourceScan) => string[] }[] = [
  {
    form: "a namespace import of the SDK",
    files: [{ rel: "src/cli/x.ts", text: 'import * as L from "@linear/sdk";\nconsole.log(L);' }],
    check: linearOutside,
  },
  {
    form: "a re-export of the SDK",
    files: [{ rel: "src/cli/x.ts", text: 'export { LinearClient as C } from "@linear/sdk";' }],
    check: linearOutside,
  },
  {
    form: "require() of the SDK through a constant",
    files: [{ rel: "src/cli/x.ts", text: 'const PKG = "@linear/sdk";\nrequire(PKG);' }],
    check: linearOutside,
  },
  {
    form: "a dynamic import built from parts",
    files: [{ rel: "src/cli/x.ts", text: 'const S = "@linear";\nawait import(S + "/sdk");' }],
    check: linearOutside,
  },
  {
    form: "the API host built from an imported constant",
    files: [
      { rel: "src/core/hosts.ts", text: 'export const VENDOR = "linear";' },
      {
        rel: "src/cli/x.ts",
        text: `import { VENDOR as v } from "../core/hosts.ts";\nfetch(\`https://api.\${v}.app/graphql\`);`,
      },
    ],
    check: linearOutside,
  },
  {
    form: "an MCP client loaded through a constant",
    files: [
      {
        rel: "src/cli/x.ts",
        text: 'const M = "@modelcontextprotocol/sdk/client";\nawait import(M);',
      },
    ],
    check: mcpClients,
  },
];

describe("the Linear boundary", () => {
  const scan = new SourceScan(SOURCES);

  test("the scan finds the Linear adapter's own import", () => {
    expect(scan.imports("src/trackers/linear.ts")).toContain("@linear/sdk");
  });

  test("no file outside trackers/ imports @linear/sdk or names api.linear.app", () => {
    expect(scan.files.filter((f) => !inTrackers(f)).length).toBeGreaterThan(0);
    expect(linearOutside(scan)).toEqual([]);
  });

  test("no file imports an MCP client", () => {
    expect(mcpClients(scan)).toEqual([]);
  });

  test("a comment that names the SDK is not an import", () => {
    const files = [...SOURCES, { rel: "src/cli/x.ts", text: '// import "@linear/sdk"\n' }];
    expect(linearOutside(new SourceScan(files))).toEqual([]);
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
