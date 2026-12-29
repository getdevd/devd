import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const FLAGS = [
  "--setup",
  "make deps",
  "--lint",
  "make lint",
  "--test",
  "make test",
  "--test-report",
  "out/report.xml",
  "--targeted",
  "make test FILES={files}",
  "--test-glob",
  "**/*_test.go",
  "--test-glob",
  "t/*.t",
];

// The form biome ci accepts: short arrays on one line, one member per line in objects.
const EXPECTED = `{
  "lint": ["make", "lint"],
  "test": ["make", "test"],
  "setup": ["make", "deps"],
  "test_report": "out/report.xml",
  "default_branch": "main",
  "verify": {
    "targeted_cmd": "make test FILES={files}",
    "test_globs": ["**/*_test.go", "t/*.t"]
  },
  "release": {
    "mode": "merge",
    "authority": "em"
  }
}
`;

async function writtenConfig(flags: string[]): Promise<string> {
  const root = tempDir();
  const errs: string[] = [];
  const deps = {
    ...depsFor(
      { home: root, clock: new FakeClock() },
      () => {},
      (t) => errs.push(t),
    ),
    cwd: root,
    repoAdd: {
      isTTY: () => false,
      gate: async () => {
        mkdirSync(join(root, "out"), { recursive: true });
        writeFileSync(join(root, "out/report.xml"), "<testsuites/>");
        return { ok: true, detail: "" };
      },
    },
  };
  const mod = await import("../../../src/cli/repo-add.ts");
  const code = await mod.repoCommand(["add", root, "--default-branch", "main", ...flags], deps);
  expect(errs.join("")).toBe("");
  expect(code).toBe(0);
  const text = readFileSync(join(root, ".devd", "config.json"), "utf8");
  return text;
}

test("repo add writes the config text in the form biome accepts", async () => {
  expect(await writtenConfig(FLAGS)).toBe(EXPECTED);
});

test("an array that fits only without its key stays expanded", async () => {
  const long = "x".repeat(42);
  const flags = FLAGS.map((f) => (f === "make deps" ? `${long} ${long}` : f));
  const text = await writtenConfig(flags);
  expect(text).toContain(`  "setup": [\n    "${long}",\n    "${long}"\n  ],`);
});

test("the last member counts no comma when it fits in exactly 100 columns", async () => {
  const flagsFor = (glob: string) => FLAGS.map((f) => (f === "t/*.t" ? glob : f));
  const exact = "g".repeat(62);
  const fit = await writtenConfig(flagsFor(exact));
  expect(fit).toContain(`    "test_globs": ["**/*_test.go", "${exact}"]\n`);
  const over = await writtenConfig(flagsFor(`${exact}g`));
  expect(over).toContain(`    "test_globs": [\n`);
});
