/**
 * Every temp file or folder of devd comes from `devdTemp` (src/core/devd-temp.ts), so the
 * disk cleanup can find it. This test fails when another source file calls `mkdtemp`,
 * `os.tmpdir()` or names a path under `/tmp`. A line may opt out with a comment
 * `devd-temp-allow: <reason>` on the same line or the line above, for a path that is not on
 * this host's disk (a container path) or that devd only reads.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../../helpers/tmp.ts";

const REPO_ROOT = join(import.meta.dir, "../../..");
const HELPER = "src/core/devd-temp.ts";
const ALLOW = "devd-temp-allow:";
const BAD: readonly [string, RegExp][] = [
  // Any mention of the name, so an alias (`import { tmpdir as t }`) or a namespace use is caught too.
  ["mkdtemp", /\bmkdtemp\w*/],
  ["os.tmpdir()", /\btmpdir\b/],
  // hygiene-allow temp-dir: the lint looks for this very text.
  ["a path under /tmp", /["'`]\/(var\/)?tmp\b/],
];

/** The forbidden calls in one source file, as `path:line: what`. */
function violations(path: string, source: string): string[] {
  if (path === HELPER) return [];
  const lines = source.split("\n");
  const found: string[] = [];
  lines.forEach((text, i) => {
    const code = text.trim();
    if (code.startsWith("//") || code.startsWith("*") || code.startsWith("/*")) return;
    if (text.includes(ALLOW) || (lines[i - 1] ?? "").includes(ALLOW)) return;
    for (const [what, re] of BAD) if (re.test(text)) found.push(`${path}:${i + 1}: ${what}`);
  });
  return found;
}

function sources(dir: string): string[] {
  return readdirSync(join(REPO_ROOT, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    if (statSync(join(REPO_ROOT, rel)).isDirectory()) return sources(rel);
    return rel.endsWith(".ts") ? [rel] : [];
  });
}

describe("devd temp files", () => {
  test("the lint fails on mkdtemp, os.tmpdir() and a system temp path, and not on the helper", () => {
    const samples = [
      'const d = mkdtempSync(join(base, "x-"));',
      "const d = os.tmpdir();",
      // hygiene-allow temp-dir: a sample source the lint must reject.
      'const f = "/tmp/devd-out.txt";',
    ];
    const got = samples.map((s, i) => violations(`src/a${i}.ts`, `${s}\n`));
    expect(got.map((g) => g.length)).toEqual([1, 1, 1]);
    expect(got.flat()).toHaveLength(3);
    expect(violations(HELPER, samples.join("\n"))).toEqual([]);
    expect(violations("src/b.ts", `// devd-temp-allow: a container path\n${samples[2]}\n`)).toEqual(
      [],
    );
    // An aliased or namespaced import is a use too.
    const aliased = [
      'import { tmpdir as where } from "node:os";\nwhere();',
      'import * as fs from "node:fs";\nfs.mkdtempSync(x);',
      'import { mkdtemp as make } from "node:fs/promises";\nawait make(x);',
    ];
    for (const [i, source] of aliased.entries())
      expect(violations(`src/d${i}.ts`, source).length).toBeGreaterThan(0);
    expect(violations("src/c.ts", "// mkdtemp is not called here\n")).toEqual([]);
  });

  test("no source file of src makes a temp path outside the helper", () => {
    const all = sources("src");
    expect(all).toContain(HELPER);
    const found = all.flatMap((p) => violations(p, readFileSync(join(REPO_ROOT, p), "utf8")));
    expect(found).toEqual([]);
  });

  test("devdTemp makes a private folder under tmp/<kind>/<owner>/ with a marker", async () => {
    const mod = await import("../../../src/core/devd-temp.ts").catch(() => null);
    expect(mod?.devdTemp).toBeDefined();
    const { devdTemp, TEMP_MARKER } = mod ?? {};
    if (devdTemp === undefined || TEMP_MARKER === undefined) return;
    const home = tempDir();
    mkdirSync(home, { recursive: true });
    const dir = devdTemp("review", "MOX-5", { env: { HOME: home }, maxAgeS: 60 });
    expect(dir.startsWith(join(home, ".devd/tmp/review/MOX-5/"))).toBe(true);
    const marker = readFileSync(join(dir, TEMP_MARKER), "utf8");
    expect(marker).toContain("owner=MOX-5\n");
    expect(marker).toMatch(/created=\d+\n/);
    expect(marker).toContain("max_age_s=60\n");
    expect(existsSync(dir)).toBe(true);
  });
});
