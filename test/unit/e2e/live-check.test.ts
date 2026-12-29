import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../../helpers/tmp.ts";

const PROV = { binary_sha256: "b", installer_sha256: "i", plugin_sha256: "p" };
const FLAGS = [
  "--run-id",
  "r1",
  "--binary-sha256",
  "b",
  "--installer-sha256",
  "i",
  "--plugin-sha256",
  "p",
];

async function setup(pass = true, provenance?: unknown) {
  const mod = await import("../../../scripts/e2e/live-check.ts").catch(() => null);
  expect(mod?.liveCheck).toBeDefined();
  const bundle = await import("../../../scripts/e2e/bundle.ts");
  const root = tempDir("live-check-");
  const bundleDir = join(root, "bundle");
  bundle.writeBundle(bundleDir, {
    machine: "m1",
    parts: { run: { run_id: "r1" }, session: { ids: ["s1"] } },
  });
  const reportPath = join(root, "report.json");
  writeFileSync(
    reportPath,
    JSON.stringify({
      run_id: "r1",
      result: { pass },
      provenance: provenance ?? PROV,
      sessions: ["s1"],
    }),
  );
  const run = (argv: string[]) => {
    const lines: string[] = [];
    const code = mod?.liveCheck(argv, (s) => lines.push(s));
    return { code, lines };
  };
  return { root, bundleDir, reportPath, run };
}

describe("liveCheck", () => {
  const args = (s: { reportPath: string; bundleDir: string }, machine = "m1") => [
    s.reportPath,
    "--bundle",
    s.bundleDir,
    "--machine",
    machine,
    ...FLAGS,
  ];

  test("a good bundle prints ok and returns 0", async () => {
    const s = await setup();
    expect(s.run(args(s))).toEqual({ code: 0, lines: ["ok"] });
  });

  test("failed report and machine mismatch return 1", async () => {
    const f = await setup(false);
    expect(f.run(args(f))).toEqual({ code: 1, lines: ["fail: report failed"] });
    const s = await setup();
    expect(s.run(args(s, "m2"))).toEqual({
      code: 1,
      lines: ["fail: bundle invalid: machine mismatch"],
    });
  });

  test("an edited bundle part returns 1", async () => {
    const s = await setup();
    const f = join(s.bundleDir, "run.json");
    writeFileSync(f, readFileSync(f, "utf8").replace("r1", "r2"));
    expect(s.run(args(s))).toEqual({ code: 1, lines: ["fail: bundle invalid: hash mismatch"] });
  });

  test("a missing report file gives bad report", async () => {
    const s = await setup();
    expect(s.run(args({ reportPath: join(s.root, "none.json"), bundleDir: s.bundleDir }))).toEqual({
      code: 1,
      lines: ["fail: bad report"],
    });
  });

  test("a missing option or a bad command line prints one usage line and returns 2", async () => {
    const s = await setup();
    const full = args(s);
    const cases: string[][] = [[], [...full, "--bogus"], [...full, "extra"]];
    for (const opt of ["--bundle", "--machine", ...FLAGS.filter((f) => f.startsWith("--"))]) {
      const at = full.indexOf(opt);
      cases.push(full.filter((_, k) => k !== at && k !== at + 1));
    }
    for (const argv of cases) {
      const { code, lines } = s.run(argv);
      expect(code).toBe(2);
      expect(lines).toHaveLength(1);
      expect(lines[0]?.startsWith("usage:")).toBe(true);
    }
  });

  test("hash flags that differ from the report provenance return 1", async () => {
    const s = await setup();
    const bad = args(s);
    bad[bad.indexOf("--binary-sha256") + 1] = "x";
    expect(s.run(bad)).toEqual({ code: 1, lines: ["fail: provenance mismatch"] });
  });

  test("an older matching report and bundle fail for a new run id", async () => {
    const s = await setup();
    const argv = args(s);
    argv[argv.indexOf("--run-id") + 1] = "r2";
    expect(s.run(argv)).toEqual({ code: 1, lines: ["fail: run id mismatch"] });
  });

  test("a report with no sessions key returns 1 with session mismatch", async () => {
    const s = await setup();
    writeFileSync(
      s.reportPath,
      JSON.stringify({ run_id: "r1", result: { pass: true }, provenance: PROV }),
    );
    expect(s.run(args(s))).toEqual({ code: 1, lines: ["fail: session mismatch"] });
  });

  test("a report with an empty sessions list returns 1", async () => {
    const s = await setup();
    writeFileSync(
      s.reportPath,
      JSON.stringify({ run_id: "r1", result: { pass: true }, provenance: PROV, sessions: [] }),
    );
    expect(s.run(args(s))).toEqual({ code: 1, lines: ["fail: session mismatch"] });
  });

  test("an unknown session id prints session mismatch and returns 1", async () => {
    const s = await setup();
    writeFileSync(
      s.reportPath,
      JSON.stringify({ run_id: "r1", result: { pass: true }, provenance: PROV, sessions: ["s9"] }),
    );
    expect(s.run(args(s))).toEqual({ code: 1, lines: ["fail: session mismatch"] });
  });
});
