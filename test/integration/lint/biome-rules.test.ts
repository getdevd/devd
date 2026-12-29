/**
 * The custom Biome rules: no `any`; no `as` outside parser files; no Bun.spawn,
 * timers, Bun.sleep or Date.now() outside src/core/.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { FixtureRepo, GIT_MS } from "../../helpers/fixture-repo.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The longest the Biome run may take. */
const BIOME_MS = 60_000;
/** FixtureRepo.create (init, add, commit), the Biome run, and cleanup. */
const SETUP_BUDGET = 3 * GIT_MS + BIOME_MS + 15_000;

const OUTSIDE = `export const a = Date.now();
export const b = Bun.spawn(["ls"]);
export const c = Bun.spawnSync(["ls"]);
export const d = Bun.sleep(5);
export const e = JSON.parse("1") as number;
export const f = [1] as const;
export const g = (x: any) => x;
setInterval(() => {}, 1);
`;

const CORE = `export const a = Date.now();
export const b = Bun.spawn(["ls"]);
export const d = Bun.sleep(5);
setTimeout(() => {}, 1);
export const e = JSON.parse("1") as number;
`;

const PARSER = `export const e = JSON.parse("1") as number;
`;

let repo: FixtureRepo;
let output = "";
let annotations: { rule: string; at: string }[] = [];

beforeAll(async () => {
  repo = await FixtureRepo.create();
  repo.write("src/cli/outside.ts", OUTSIDE);
  repo.write("src/core/inside.ts", CORE);
  repo.write("src/cli/value.parser.ts", PARSER);
  repo.write("src/cli/imports.ts", 'import { spawn } from "node:child_process";\n\nspawn("ls");\n');
  const res = await exec({
    cmd: process.execPath,
    args: [
      "x",
      "--bun",
      "biome",
      "lint",
      "--colors=off",
      // The GitHub annotation format: one stable line per diagnostic with its rule,
      // file and line, instead of the human report's layout.
      "--reporter=github",
      "--max-diagnostics=200",
      "src/cli/outside.ts",
      "src/core/inside.ts",
      "src/cli/value.parser.ts",
      "src/cli/imports.ts",
    ],
    purpose: "test: biome rules",
    timeoutMs: BIOME_MS,
    cwd: repo.dir,
    env: childEnv(tempDir()),
  });
  output = `${res.stdout}\n${res.stderr}`;
  annotations = [...output.matchAll(/^::error title=([^,]+),file=([^,]+),line=(\d+),/gm)].map(
    (m) => ({ rule: m[1] ?? "", at: `${(m[2] ?? "").replace(`${repo.dir}/`, "")}:${m[3]}` }),
  );
}, SETUP_BUDGET);

afterAll(() => repo.remove());

/** Every flagged place, as "file:line". */
function flagged(): string[] {
  return [...new Set(annotations.map((a) => a.at))].sort();
}

/** The rules flagged in one file. */
function rulesIn(file: string): string[] {
  return [...new Set(annotations.filter((a) => a.at.startsWith(file)).map((a) => a.rule))].sort();
}

describe("custom lint rules", () => {
  test("outside src/core/: Date.now, Bun.spawn, Bun.sleep, timers, as, as const and any are each flagged", () => {
    const lines = flagged().filter((f) => f.startsWith("src/cli/outside.ts"));
    // Line 6 is `as const`: outside a parser file it is an assertion like any other.
    expect(lines).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => `src/cli/outside.ts:${n}`));
    expect(output).toContain("Date.now() is only allowed in src/core/");
    expect(output).toContain("Bun.spawn and Bun.sleep are only allowed in src/core/");
    expect(rulesIn("src/cli/outside.ts")).toEqual([
      "lint/style/noRestrictedGlobals",
      "lint/suspicious/noExplicitAny",
      "plugin",
    ]);
  });

  test("inside src/core/: process and time calls pass, but `as` is still flagged", () => {
    expect(flagged().filter((f) => f.startsWith("src/core/inside.ts"))).toEqual([
      "src/core/inside.ts:5",
    ]);
  });

  test("a parser file may use `as`", () => {
    expect(flagged().filter((f) => f.startsWith("src/cli/value.parser.ts"))).toEqual([]);
  });

  test("node:child_process is refused outside src/core/", () => {
    expect(flagged()).toContain("src/cli/imports.ts:1");
    expect(output).toContain("Only src/core/ starts processes");
  });
});
